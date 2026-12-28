"""
Cotton mixing service.

No database, no accounts and no state: a problem goes in, an answer comes out.
It has no authentication of its own, so it must only be reachable from the
backend on the same machine.
"""

import os

from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse

from .model import pick_solver, solve_bales, solve_mix
from .schemas import BaleSolveRequest, BaleSolveResponse, SolveRequest, SolveResponse
from .withheld import WithheldError

MAX_COTTONS = int(os.getenv("MAX_COTTONS", "100"))
# Bales in one bale-wise mix: a mill's tested stock on hand, one binary each.
MAX_BALES = int(os.getenv("MAX_BALES", "3000"))
BALE_TIME_LIMIT = float(os.getenv("BALE_TIME_LIMIT", "25"))

app = FastAPI(title="Cotton mixing solver")


@app.exception_handler(WithheldError)
def withheld(_request, exc: WithheldError) -> JSONResponse:
    return JSONResponse(status_code=501, content={"detail": str(exc)})


@app.get("/health")
def health() -> dict:
    """Name the engine that will be used. PuLP imports happily with none at all."""
    solver = pick_solver()
    return {"status": "ok", "solver": solver.name, "solver_available": bool(solver.available())}


@app.post("/solve", response_model=SolveResponse)
def solve(request: SolveRequest) -> SolveResponse:
    """Solve one mixing problem.

    An impossible mix is a 200 with `status: "infeasible"` and the reasons, not
    an HTTP error: "these cottons cannot meet your targets" is a proper answer to
    a proper question.
    """
    if len(request.cottons) > MAX_COTTONS:
        raise HTTPException(413, f"Too many cottons: {len(request.cottons)} (limit {MAX_COTTONS})")
    return solve_mix(request)


@app.post("/solve_bales", response_model=BaleSolveResponse)
def solve_bales_endpoint(request: BaleSolveRequest) -> BaleSolveResponse:
    """Pick individual bales for one mixing, from each bale's own test values."""
    if len(request.bales) > MAX_BALES:
        raise HTTPException(413, f"Too many bales: {len(request.bales)} (limit {MAX_BALES})")
    return solve_bales(request, time_limit=BALE_TIME_LIMIT)
