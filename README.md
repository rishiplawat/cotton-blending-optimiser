# Cotton Blending Optimiser

Picks which cotton bales to blend so that the yarn meets its fibre-quality limits at the lowest possible cost.

This is an incomplete version of a paid product, published to show how it works. Some critical parts are left out, so it does not run as a whole. **The full tool is on [SLIMiot](https://slimiot.com/textile/mix/bales), where you can try it with an example.**

## What it does

- **Bale-wise blending.** Every bale has its own test results, and the answer is the list of bale numbers to pick.
- **Lot-wise blending.** For cotton tested by sample, the answer is how many bales to take from each lot.
- **Limits on the blend:** length, strength, fineness, colour, short fibre and more, each with a minimum, a maximum or both.
- **Clear refusals.** If no blend can meet the limits, it says which limit is the problem and what the cotton could reach instead.
- **Live bale stock.** An ERP system sends its bales in. Confirming a blend takes them out of stock and tells the ERP system which ones to deduct.
- **Permanent history.** Every saved blend keeps the prices and test results it was worked out with, and can't be deleted.

## How it works

```
web (React, TypeScript)  →  backend (Node.js, Express, MongoDB)  →  solver (Python, FastAPI, HiGHS)
                                     ↕
                          the mill's own ERP system
```

**Solver.** Blending is a mixed-integer linear program: each bale is taken whole or not at all, and the total cost is minimised within the quality limits. It stops once the answer is proved to be within 1% of the lowest possible cost. In 40 test runs with 3,000 bales each, the median time was 0.4 seconds and the slowest 3.8.

**Reserving bales.** Two people can confirm blends that share a bale at the same moment. Each bale is claimed in one atomic step, so only one of them can get it, and the other blend is refused as a whole.

**Telling the ERP system.** Each confirmed or cancelled blend becomes a numbered, signed message (HMAC-SHA256). Failed deliveries are retried after about 30 seconds, then less often, up to hourly, for three days. Messages arrive in order, survive a restart, and only go to public HTTPS addresses.

## What's in this repository

| Folder | Contents |
|---|---|
| `solver/app` | The optimisation service: request and response models, solving, engine choice, time limits, reporting |
| `solver/checks` | Recorded answers from the full engine, compared with every possible blend |
| `backend` | Blending, cotton inventory, bale stock and message delivery |
| `web/src` | The bale-wise blending, bale stock, inventory and history screens |

**Not included:**

- the quality model, the explanation of impossible blends and the spinning index (`solver/app/withheld.py`)
- the standard fibre limits for each yarn (`backend/withheld.js`)
- automatic colour bands and column matching for imported sheets (`web/src/withheld.ts`)
- the lot-wise blending screen, results analysis and buying advisor
- accounts, subscriptions, app start-up, shared components, translations, Excel handling and type definitions

Where a missing function is called, the call and the code around it are the real ones.

## Running the tests

You need Python 3.12 or later and Node.js 22 or later. The first backend run downloads a copy of MongoDB.

```bash
cd solver
pip install -r requirements.txt
python -m pytest

cd ../backend
npm ci
npm test
```

- **Solver:** checks 60 recorded answers against all 4,095 possible blends of 12 bales, and 108 more for a stock of 60 bales.
- **Backend:** runs against a real MongoDB, with simple stand-ins for the account code. It covers simultaneous reservations, failing and restarting ERP servers, and saved history.

All bales and prices in the tests are made up.

## Licence

All rights reserved. You're welcome to read the code and run the tests, but not to reuse it. See [LICENSE](LICENSE).
