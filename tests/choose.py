"""Offline selection Agent. Only input is the unlabelled, neutral menu."""
import json
import hashlib
import os
from pathlib import Path
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

REVISION = "5617a9f61b028005a4858fdac845db406aefb181"
ROOT = Path(os.environ.get("HF_HOME", Path.home() / ".cache/huggingface"))
MODEL = ROOT / "hub/models--BAAI--bge-m3/snapshots" / REVISION / "onnx"
OUT = Path(".artifacts")

def encode(texts):
    tok = Tokenizer.from_file(str(MODEL / "tokenizer.json"))
    tok.enable_padding(pad_id=1, pad_token="<pad>")
    tok.enable_truncation(max_length=256)
    config = ort.SessionOptions()
    config.intra_op_num_threads = 4
    sess = ort.InferenceSession(str(MODEL / "model.onnx"), sess_options=config,
                                providers=["CPUExecutionProvider"])
    result = {}
    texts = sorted(set(texts), key=lambda t: (len(t), t))
    for start in range(0, len(texts), 12):
        block = texts[start:start+12]
        tokens = tok.encode_batch(block)
        ids = np.array([x.ids for x in tokens], dtype=np.int64)
        attention = np.array([x.attention_mask for x in tokens], dtype=np.int64)
        embeddings, = sess.run(["sentence_embedding"], {"input_ids": ids, "attention_mask": attention})
        for s, vec in zip(block, embeddings):
            result[s] = vec / max(1e-10, np.linalg.norm(vec))
    return result

def choose(vec, query, menu):
    # Threshold and margin are fixed before the blind questions exist.
    ranked = sorted([(float(vec[query] @ vec[r["title"]]), r["id"]) for r in menu], reverse=True)
    if not ranked:
        return {"id": None, "reason": "empty"}
    first, key = ranked[0]
    margin = first-ranked[1][0] if len(ranked) > 1 else None
    ambiguous = margin is not None and margin < 0.025
    skip = first < 0.58 or ambiguous
    return {"id": None if skip else key, "top": first, "margin": margin,
            "reason": "weak" if first < 0.58 else "ambiguous" if ambiguous else "selected"}

if __name__ == "__main__":
    raw = (OUT/"selection-input.json").read_bytes()
    data = json.loads(raw)
    assert len(data) == 66
    assert all(set(r) == {"query","pool","candidates"} and len(r["pool"]) >= 5 and
               all(set(p) == {"id","title"} for p in r["pool"] + r["candidates"]) for r in data)
    vec = encode([r["query"] for r in data] + [p["title"] for r in data for p in r["pool"]])
    predictions = [{k:choose(vec, r["query"], r[k]) for k in ["pool", "candidates"]} for r in data]
    (OUT/"choices.json").write_text(json.dumps({"model": REVISION, "input": hashlib.sha256(raw).hexdigest(),
        "threshold":0.58,"margin":0.025,"decisions":predictions}, indent=2), encoding="utf-8")
