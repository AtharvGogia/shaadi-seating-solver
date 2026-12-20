"""Deploy the Shaadi Seating Solver: IAM roles, 4 Lambdas, an Express Step Functions
workflow, a Lambda Function URL, and Amplify Hosting for the frontend.
Idempotent: re-run to update. Uses your default AWS credentials and region.

    python deploy/deploy.py            # deploy everything
"""
import io, json, os, sys, time, zipfile, urllib.request
import boto3
from botocore.exceptions import ClientError

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NAME = "shaadi-seating"
session = boto3.session.Session()
region = session.region_name or "ap-south-1"
iam, lam, sfn, amp = (session.client(s, region_name=region) for s in ("iam", "lambda", "stepfunctions", "amplify"))
account = session.client("sts").get_caller_identity()["Account"]
print(f"Deploying to account {account}, region {region}")


def role(name, service, policies, inline=None):
    trust = {"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Principal": {"Service": service}, "Action": "sts:AssumeRole"}]}
    try:
        arn = iam.create_role(RoleName=name, AssumeRolePolicyDocument=json.dumps(trust))["Role"]["Arn"]
        created = True
    except iam.exceptions.EntityAlreadyExistsException:
        arn = iam.get_role(RoleName=name)["Role"]["Arn"]
        created = False
    for p in policies:
        iam.attach_role_policy(RoleName=name, PolicyArn=p)
    if inline:
        iam.put_role_policy(RoleName=name, PolicyName=f"{name}-inline", PolicyDocument=json.dumps(inline))
    return arn, created


def zip_backend():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for f in ("index.js", "solver.js"):
            z.write(os.path.join(ROOT, "backend", f), f)
    return buf.getvalue()


def lambda_fn(name, handler, role_arn, code, env=None, timeout=30, memory=1024):
    cfg = dict(Runtime="nodejs22.x", Handler=f"index.{handler}", Role=role_arn, Timeout=timeout, MemorySize=memory,
               Environment={"Variables": env or {}})
    for attempt in range(10):  # new IAM roles take a few seconds to become assumable
        try:
            try:
                lam.get_function(FunctionName=name)
                lam.update_function_code(FunctionName=name, ZipFile=code)
                lam.get_waiter("function_updated_v2").wait(FunctionName=name)
                lam.update_function_configuration(FunctionName=name, **cfg)
            except lam.exceptions.ResourceNotFoundException:
                lam.create_function(FunctionName=name, Code={"ZipFile": code}, **cfg)
            lam.get_waiter("function_active_v2").wait(FunctionName=name)
            lam.get_waiter("function_updated_v2").wait(FunctionName=name)
            return lam.get_function(FunctionName=name)["Configuration"]["FunctionArn"]
        except ClientError as e:
            if "cannot be assumed" in str(e) or "InvalidParameterValue" in str(e):
                time.sleep(4); continue
            raise
    raise RuntimeError(f"could not create {name}")


def main():
    basic = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
    step_role, _ = role(f"{NAME}-step-lambda", "lambda.amazonaws.com", [basic])
    code = zip_backend()
    arns = {
        "ValidateArn": lambda_fn(f"{NAME}-validate", "validate", step_role, code, memory=512),
        "SolveArn": lambda_fn(f"{NAME}-solve", "solveSeed", step_role, code, timeout=60, memory=1769),
        "PickBestArn": lambda_fn(f"{NAME}-pick-best", "pickBest", step_role, code, memory=512),
    }
    print("Step Lambdas ready")

    sfn_role, created = role(f"{NAME}-sfn", "states.amazonaws.com", [], inline={
        "Version": "2012-10-17",
        "Statement": [
            {"Effect": "Allow", "Action": "lambda:InvokeFunction", "Resource": [a for a in arns.values()] + [a + ":*" for a in arns.values()]},
            {"Effect": "Allow", "Action": ["logs:*"], "Resource": "*"},
        ]})
    if created:
        time.sleep(10)
    with open(os.path.join(ROOT, "statemachine", "seating.asl.json")) as f:
        definition = f.read()
    for k, v in arns.items():
        definition = definition.replace("${" + k + "}", v)
    sm_name = f"{NAME}-workflow"
    sm_arn = f"arn:aws:states:{region}:{account}:stateMachine:{sm_name}"
    for attempt in range(6):
        try:
            try:
                sfn.describe_state_machine(stateMachineArn=sm_arn)
                sfn.update_state_machine(stateMachineArn=sm_arn, definition=definition, roleArn=sfn_role)
            except sfn.exceptions.StateMachineDoesNotExist:
                sfn.create_state_machine(name=sm_name, definition=definition, roleArn=sfn_role, type="EXPRESS")
            break
        except ClientError as e:
            if "AccessDenied" in str(e) or "not authorized" in str(e):
                time.sleep(5); continue
            raise
    print("State machine ready:", sm_arn)

    api_role, _ = role(f"{NAME}-api", "lambda.amazonaws.com", [basic], inline={
        "Version": "2012-10-17",
        "Statement": [{"Effect": "Allow", "Action": "states:StartSyncExecution", "Resource": sm_arn}]})
    api_fn = f"{NAME}-api"
    lambda_fn(api_fn, "api", api_role, code, env={"STATE_MACHINE_ARN": sm_arn}, timeout=120, memory=512)
    cors = {"AllowOrigins": ["*"], "AllowMethods": ["POST"], "AllowHeaders": ["content-type"], "MaxAge": 3600}
    try:
        url = lam.create_function_url_config(FunctionName=api_fn, AuthType="NONE", Cors=cors)["FunctionUrl"]
    except lam.exceptions.ResourceConflictException:
        url = lam.update_function_url_config(FunctionName=api_fn, AuthType="NONE", Cors=cors)["FunctionUrl"]
    for sid, kwargs in (("public-url", dict(Action="lambda:InvokeFunctionUrl", FunctionUrlAuthType="NONE")),
                        ("public-invoke", dict(Action="lambda:InvokeFunction", InvokedViaFunctionUrl=True))):
        try:
            lam.add_permission(FunctionName=api_fn, StatementId=sid, Principal="*", **kwargs)
        except lam.exceptions.ResourceConflictException:
            pass
        except Exception as e:  # older boto3 without InvokedViaFunctionUrl
            print("note:", sid, e)
    print("API:", url)

    # Frontend -> Amplify Hosting (manual deploy, no git needed)
    with open(os.path.join(ROOT, "frontend", "config.js"), "w") as f:
        f.write(f'window.SEATING_API = "{url}";\n')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for f in os.listdir(os.path.join(ROOT, "frontend")):
            if f == "solver.js":
                continue
            z.write(os.path.join(ROOT, "frontend", f), f)
        z.write(os.path.join(ROOT, "backend", "solver.js"), "solver.js")
    apps = [a for a in amp.list_apps(maxResults=100)["apps"] if a["name"] == NAME]
    app = apps[0] if apps else amp.create_app(name=NAME, platform="WEB")["app"]
    app_id = app["appId"]
    try:
        amp.get_branch(appId=app_id, branchName="main")
    except amp.exceptions.NotFoundException:
        amp.create_branch(appId=app_id, branchName="main", stage="PRODUCTION")
    dep = amp.create_deployment(appId=app_id, branchName="main")
    req = urllib.request.Request(dep["zipUploadUrl"], data=buf.getvalue(), method="PUT", headers={"Content-Type": "application/zip"})
    urllib.request.urlopen(req).read()
    job = amp.start_deployment(appId=app_id, branchName="main", jobId=dep["jobId"])["jobSummary"]["jobId"]
    for _ in range(60):
        status = amp.get_job(appId=app_id, branchName="main", jobId=job)["job"]["summary"]["status"]
        if status in ("SUCCEED", "FAILED", "CANCELLED"):
            break
        time.sleep(3)
    print("Amplify deploy:", status)
    print(f"\nApp: https://main.{app['defaultDomain']}\nAPI: {url}")


if __name__ == "__main__":
    main()
