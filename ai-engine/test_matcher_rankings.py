import unittest
from unittest.mock import patch

import matcher
import semantic_matcher


class MatcherRankingTests(unittest.TestCase):
    def run_with_fixed_scores(
        self,
        jobs,
        semantic_scores,
        recall_scores,
        tfidf_scores,
        position_scores,
        extra_scores,
        top_n=None,
    ):
        def fake_recall(_resume, jd_skills):
            job_id = jd_skills[0]
            return recall_scores[job_id], [job_id], []

        with (
            patch.object(matcher, "extract_skills", side_effect=lambda text: [text]),
            patch.object(matcher, "_compute_semantic_scores", return_value=semantic_scores),
            patch.object(matcher, "compute_skill_recall", side_effect=fake_recall),
            patch.object(
                matcher,
                "compute_tfidf_score",
                side_effect=lambda _resume, jd_text: tfidf_scores[jd_text],
            ),
            patch.object(
                matcher,
                "compute_position_bonus",
                side_effect=lambda _resume, matched: position_scores[matched[0]],
            ),
            patch.object(
                matcher,
                "compute_extra_skills_bonus",
                side_effect=lambda _resume, jd_skills: (extra_scores[jd_skills[0]], []),
            ),
        ):
            return matcher.match_jobs("resume", jobs, top_n=top_n)

    def test_returns_all_candidates_for_improved_ranking(self):
        jobs = [
            {"_idx": index, "title": "Duplicate title", "description": f"job-{index}"}
            for index in range(8)
        ]
        job_ids = [job["description"] for job in jobs]
        semantic_scores = {
            index: {
                "semantic_similarity": 0.9 if index == 7 else (index + 1) / 10,
                "semantic_error": None,
            }
            for index in range(8)
        }
        recall_scores = {job_id: 0.8 if job_id == "job-7" else 0.2 for job_id in job_ids}
        tfidf_scores = {
            job_id: 0.0
            if job_id == "job-7"
            else 0.5 + int(job_id.split("-")[1]) * 0.06
            for job_id in job_ids
        }
        position_scores = {job_id: 0.0 if job_id == "job-7" else 1.0 for job_id in job_ids}
        extra_scores = {job_id: 0.0 if job_id == "job-7" else 1.0 for job_id in job_ids}

        results = self.run_with_fixed_scores(
            jobs,
            semantic_scores,
            recall_scores,
            tfidf_scores,
            position_scores,
            extra_scores,
        )

        self.assertEqual(len(results), 8)
        self.assertEqual([match["_idx"] for match in results], [6, 5, 4, 3, 2, 1, 0, 7])
        self.assertEqual(results[-1]["_idx"], 7)
        self.assertEqual(results[-1]["title"], "Duplicate title")
        self.assertEqual(results[-1]["improved_score"], 84.71)
        self.assertEqual(
            [
                match["_idx"]
                for match in sorted(
                    results,
                    key=lambda match: match["improved_score"],
                    reverse=True,
                )
            ],
            [7, 6, 5, 4, 3, 2, 1, 0],
        )

    def test_explicit_result_limit_remains_supported(self):
        jobs = [
            {"_idx": index, "title": f"Job {index}", "description": f"job-{index}"}
            for index in range(8)
        ]
        job_ids = [job["description"] for job in jobs]
        scores = {job_id: 0.5 for job_id in job_ids}
        semantic_scores = {
            index: {"semantic_similarity": 0.5, "semantic_error": None}
            for index in range(8)
        }

        results = self.run_with_fixed_scores(
            jobs,
            semantic_scores,
            scores,
            scores,
            scores,
            scores,
            top_n=5,
        )

        self.assertEqual(len(results), 5)

    def test_sentence_bert_failure_is_marked_and_tfidf_fallback_is_retained(self):
        jobs = [{"_idx": 0, "title": "Fallback job", "description": "fallback-job"}]
        scores = {"fallback-job": 0.6}

        with patch.object(
            semantic_matcher,
            "get_matcher",
            side_effect=RuntimeError("Sentence-BERT unavailable"),
        ), patch.object(matcher, "extract_skills", side_effect=lambda text: [text]), patch.object(
            matcher,
            "compute_skill_recall",
            return_value=(0.6, ["fallback-job"], []),
        ), patch.object(
            matcher, "compute_tfidf_score", return_value=0.4
        ), patch.object(
            matcher, "compute_position_bonus", return_value=0.2
        ), patch.object(
            matcher, "compute_extra_skills_bonus", return_value=(0.1, [])
        ):
            result = matcher.match_jobs("resume", jobs)[0]

        self.assertIsNone(result["semantic_similarity"])
        self.assertIn("Sentence-BERT unavailable", result["semantic_error"])
        self.assertEqual(result["improved_score_source"], "tfidf_fallback")
        self.assertTrue(result["improved_score_components"]["semantic_fallback_used"])
        self.assertEqual(result["improved_score"], 48.0)
        self.assertEqual(result["baseline_score"], result["score"])

    def test_sentence_bert_score_and_original_formulas_are_preserved(self):
        jobs = [{"_idx": 0, "title": "Semantic job", "description": "semantic-job"}]
        scores = {"semantic-job": 0.6}
        semantic_scores = {
            0: {"semantic_similarity": 0.8, "semantic_error": None}
        }

        result = self.run_with_fixed_scores(
            jobs,
            semantic_scores,
            scores,
            {"semantic-job": 0.4},
            {"semantic-job": 0.2},
            {"semantic-job": 0.1},
        )[0]

        self.assertEqual(result["semantic_similarity"], 0.8)
        self.assertEqual(result["improved_score_source"], "sentence_bert")
        self.assertEqual(result["baseline_score"], 0.45)
        self.assertEqual(result["improved_score"], 68.57)


if __name__ == "__main__":
    unittest.main()
