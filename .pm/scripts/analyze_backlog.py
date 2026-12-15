#!/usr/bin/env python3
"""Pontuação multicritério do backlog (.pm/backlog/items.yaml).

total = (prioridade*0.40 + bloqueio*0.30 + facilidade*0.20 + objetivo*0.10) * 100
  prioridade: HIGH 1.0, MEDIUM 0.6, LOW 0.3
  bloqueio:   itens não concluídos que dependem deste (transitivamente) / maior contagem
  facilidade: simple 1.0, medium 0.6, complex 0.3
  objetivo:   fração dos grupos de palavras-chave do objetivo presentes no item
Só recomenda itens READY cujas dependências estão todas DONE.

Uso: python3 .pm/scripts/analyze_backlog.py [--project-root .] [--max-recommendations 3]
"""
import argparse
import json
import pathlib
import unicodedata

import yaml

PRIORITY = {"HIGH": 1.0, "MEDIUM": 0.6, "LOW": 0.3}
EASE = {"simple": 1.0, "medium": 0.6, "complex": 0.3}
# Grupos de palavras do objetivo (cabeçalho do items.yaml). Um grupo conta se
# qualquer termo dele aparece no título, descrição ou tags.
GOAL_GROUPS = [
    ["seguranca", "security"],
    ["implantacao", "deploy"],
    ["prontidao", "industrial", "internet"],
    ["artigo"],
]


def norm(text):
    text = unicodedata.normalize("NFKD", str(text).lower())
    return "".join(c for c in text if not unicodedata.combining(c))


def analyze(items, max_n):
    by_id = {i["id"]: i for i in items}
    open_ids = {i["id"] for i in items if i.get("status") != "DONE"}
    dependents = {i["id"]: set() for i in items}
    for i in items:
        for d in i.get("dependencies") or []:
            dependents.setdefault(d, set()).add(i["id"])

    def unblocks(item_id, seen=None):
        seen = set() if seen is None else seen
        for child in dependents.get(item_id, ()):
            if child in open_ids and child not in seen:
                seen.add(child)
                unblocks(child, seen)
        return seen

    blocking = {i: unblocks(i) for i in by_id}
    max_block = max([len(v) for k, v in blocking.items() if k in open_ids] + [1])

    scored = []
    for it in items:
        if it.get("status") == "DONE":
            continue
        text = norm(" ".join([it.get("title", ""), it.get("description", ""),
                              " ".join(it.get("tags") or [])]))
        goal = sum(any(k in text for k in g) for g in GOAL_GROUPS) / len(GOAL_GROUPS)
        p = PRIORITY.get(it.get("priority"), 0.6)
        b = len(blocking[it["id"]]) / max_block
        e = EASE.get(it.get("complexity"), 0.6)
        total = round((p * 0.4 + b * 0.3 + e * 0.2 + goal * 0.1) * 100)
        conf = 0.5
        conf += 0.2 if len(it.get("description", "")) > 100 else 0
        conf += 0.1 if it.get("priority") else 0
        conf += 0.1 if it.get("tags") else 0
        conf += 0.1 if it.get("estimated_hours") is not None else 0
        deps_ok = all(by_id.get(d, {}).get("status") == "DONE"
                      for d in it.get("dependencies") or [])
        scored.append({
            "id": it["id"], "title": it["title"], "status": it.get("status"),
            "priority": it.get("priority"), "complexity": it.get("complexity"),
            "estimated_hours": it.get("estimated_hours"),
            "score": total, "confidence": round(min(conf, 1.0), 2),
            "unblocks": sorted(blocking[it["id"]]),
            "breakdown": {"priority": round(p * 40, 1), "blocking": round(b * 30, 1),
                          "ease": round(e * 20, 1), "goal": round(goal * 10, 1)},
            "dependencies_met": deps_ok,
            "pending_dependencies": [d for d in it.get("dependencies") or []
                                     if by_id.get(d, {}).get("status") != "DONE"],
        })
    scored.sort(key=lambda x: (-x["score"], x["id"]))
    ready = [s for s in scored if s["status"] == "READY" and s["dependencies_met"]]
    return {"recommendations": ready[:max_n], "all_open": scored,
            "summary": {"total": len(items), "done": len(items) - len(scored),
                        "open": len(scored), "ready_now": len(ready),
                        "open_hours": sum(s["estimated_hours"] or 0 for s in scored)}}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--project-root", default=".")
    ap.add_argument("--max-recommendations", type=int, default=3)
    a = ap.parse_args()
    path = pathlib.Path(a.project_root) / ".pm/backlog/items.yaml"
    items = yaml.safe_load(path.read_text(encoding="utf-8"))["items"]
    print(json.dumps(analyze(items, a.max_recommendations), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
