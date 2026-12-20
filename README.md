<img src="assets/icon.svg" width="64" height="64" alt="">

# Shaadi Seating Solver

Seats 400 guests at a winter wedding: grandparents stay out of the draught, wheelchair users get accessible tables, the two feuding uncles sit apart, and a late RSVP is placed with as few guests moved as possible.

**Live:** https://main.d1bz07g60v2s3d.amplifyapp.com  
**Demo video:** [docs/demo.mp4](docs/demo.mp4): 85-second captioned walkthrough: solve 400 guests on AWS, check grandparents, wheelchairs and the uncles, then handle a late RSVP.

## How it works

- **Amplify Hosting** serves the floor-plan UI (`frontend/`).
- **Lambda Function URL** (`api`) starts an **Express Step Functions** workflow synchronously.
- **Step Functions** (`statemachine/seating.asl.json`): `Validate` → `Choice` → `Map` runs 4 annealing seeds in parallel on **Lambda** → `PickBest` keeps the cheapest plan and reports on it.

The solver (`backend/solver.js`) seats families as a unit. It places the hardest parties first (wheelchair, grandparents, big families), then improves the plan with simulated annealing using moves and swaps. Capacity, wheelchair space and the uncles' conflict are hard constraints; warmth, side-of-family and plan stability are soft costs. For a late RSVP, the previous plan is the starting point and every moved guest costs extra, so re-plans stay small.

The same solver runs in the browser when no API is configured.

## Deploy

```sh
pip install boto3
python deploy/deploy.py   # uses your default AWS credentials and region; safe to re-run
```
