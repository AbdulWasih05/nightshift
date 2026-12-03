"""TabPFN sidecar for nightshift: fit on a small table, return P(class 1) for new rows.

Stateless: TabPFN learns in context, so every request carries its training rows. It receives numbers only
(no titles, bodies or logins) and has no database credentials; packages/core/src/tabpfn.ts builds the matrix.
Run: .venv/Scripts/python -m uvicorn app:app --host 127.0.0.1 --port 8765
"""

from importlib.metadata import version

import numpy as np
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from tabpfn import TabPFNClassifier

# tabpfn is pinned to 2.2.1 (requirements.txt), whose default weights are TabPFN v2 (Prior Labs licence:
# Apache 2.0 with attribution). Later releases default to newer, non-commercial weights.
MODEL = f"TabPFN v2 (tabpfn {version('tabpfn')})"


def make_classifier(categorical: list[int]) -> TabPFNClassifier:
    return TabPFNClassifier(categorical_features_indices=categorical, device="cpu", random_state=0)


MAX_TRAIN = 10_000
MAX_FEATURES = 100

app = FastAPI(title="nightshift-tabpfn")


class Table(BaseModel):
    X: list[list[float]]


class Train(Table):
    y: list[int]


class FitPredictRequest(BaseModel):
    columns: list[str]
    categorical: list[int] = Field(default_factory=list)
    train: Train
    predict: Table


@app.get("/health")
def health() -> dict:
    return {"ok": True, "model": MODEL}


@app.post("/fit_predict")
def fit_predict(req: FitPredictRequest) -> dict:
    X = np.asarray(req.train.X, dtype=float)
    y = np.asarray(req.train.y, dtype=int)
    P = np.asarray(req.predict.X, dtype=float)
    width = len(req.columns)
    if not 0 < width <= MAX_FEATURES:
        raise HTTPException(400, f"need 1..{MAX_FEATURES} columns")
    if X.ndim != 2 or X.shape[1] != width or (P.size and (P.ndim != 2 or P.shape[1] != width)):
        raise HTTPException(400, "matrix width does not match columns")
    if len(X) != len(y) or not 0 < len(X) <= MAX_TRAIN:
        raise HTTPException(400, f"need 1..{MAX_TRAIN} training rows with one label each")
    if set(np.unique(y)) - {0, 1} or len(np.unique(y)) < 2:
        raise HTTPException(400, "labels must be 0/1 with both classes present")
    if any(not 0 <= c < width for c in req.categorical):
        raise HTTPException(400, "categorical index out of range")
    if not P.size:
        return {"probs": [], "model": MODEL}
    clf = make_classifier(req.categorical)
    clf.fit(X, y)
    proba = clf.predict_proba(P)
    col = list(clf.classes_).index(1)
    return {"probs": [float(p) for p in proba[:, col]], "model": MODEL}
