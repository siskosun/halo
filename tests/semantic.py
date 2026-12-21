"""Separate offline benchmark. No call to a production service or private source."""
import json
from pathlib import Path
from choose import encode, REVISION, OUT
read = lambda path: json.loads(Path(path).read_text(encoding="utf-8"))
data = read(OUT/"blind.json")
docs = [d for d in read("tests/fixtures/documents.json") if d["product"]=="A"]
extra = [{"id": key, "title": t, "body": b, "aliases": a}
         for key, p, t, b, a in read("tests/fixtures/blind-20261220-5.json")["extraDocs"] if p=="A"]
field = lambda x: " ".join([x["title"],x["body"],*x["aliases"]])
vectors = encode([field(d) for d in docs+extra] + [r["query"] for r in data["rows"]])
rows = []
for row in data["rows"]:
    scoped = docs if row["track"]=="original" else docs+extra
    scored = sorted([(float(vectors[row["query"]] @ vectors[field(d)]), d["id"]) for d in scoped], reverse=True)
    rows.append({"id":row["id"],"ranking":[key for score,key in scored if score>=.58],
                 "topScore":scored[0][0],"label":row["expected"]})
known = [r for r in rows if r["label"] is not None]
negative = [r for r in rows if r["label"] is None]
summary = {"model":REVISION, "threshold":0.58, "known":len(known),"negative":len(negative),
           "top1":sum(r["label"] in r["ranking"][:1] for r in known),
           "top3":sum(r["label"] in r["ranking"][:3] for r in known),
           "falsePositives":sum(bool(r["ranking"]) for r in negative)}
print(summary)
(OUT/"semantic.json").write_text(json.dumps({"summary":summary, "rows":rows}, indent=2), encoding="utf-8")
