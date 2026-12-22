"""Shared pure ranking helpers (cycle-free; safe to import standalone)."""

from __future__ import annotations

import math
from typing import Optional


def compute_people_rank_score(score_normalized: float, fm: Optional[dict]) -> float:
    """Boost AI score using human face recognition metrics (named people, face count, quality, smiles)."""
    base = float(score_normalized or 0.0)
    if not fm:
        return round(base, 4)
    face_cnt = max(int(fm.get("face_count", 0) or 0), int(fm.get("named_face_count", 0) or 0))
    named_cnt = int(fm.get("named_face_count", 0) or 0)
    if face_cnt <= 0 and named_cnt <= 0:
        return round(base, 4)
    avg_qual = float(fm.get("avg_face_quality", 0.0) or 0.0)
    smile_cnt = int(fm.get("smiling_face_count", 0) or 0)
    closed_cnt = int(fm.get("closed_eyes_count", 0) or 0)
    named_bonus = 0.12 * min(1.0, math.log1p(named_cnt) / math.log1p(4))
    face_bonus = 0.08 * min(1.0, math.log1p(face_cnt) / math.log1p(6))
    qual_bonus = 0.05 * max(0.0, min(1.0, avg_qual))
    smile_bonus = 0.03 * (smile_cnt / max(1, face_cnt))
    closed_penalty = 0.04 * (closed_cnt / max(1, face_cnt))
    return round(base + named_bonus + face_bonus + qual_bonus + smile_bonus - closed_penalty, 4)
