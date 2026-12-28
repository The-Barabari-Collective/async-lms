const express = require("express");
const router = express.Router();
const {
  runEvaluation,
  getEvaluationResults,
  getLatestEvaluationByAssignment,
  getAvailableEvaluators,
  syncEvaluationStatus,
  generateTestCases,
  generateRubric,
  reEvaluateSubmission,
  getResultsByAssignment,
  stopEvaluation,
  reviewEvaluationResult,
  publishEvaluationResults,
  requestStudentRecheck,
  extractPowerBiRefPack,
  dryRunPowerBi
} = require("../controllers/evaluation.controller");
const verifyToken = require("../middlewares/verfiyToken");
const isAdminOrFacilitator = require("../middlewares/isAdminOrFacilitator");
const isStudent = require("../middlewares/isStudent");

// Student re-check request on published evaluation results
router.post("/results/:resultId/recheck", verifyToken, isStudent, requestStudentRecheck);

router.use(verifyToken, isAdminOrFacilitator);

// 🚀 Run evaluation
router.post("/run", runEvaluation);

// 🛑 Stop / Cancel evaluation
router.post("/stop", stopEvaluation);
router.post("/:id/stop", stopEvaluation);

// 🚀 Re-evaluate single submission
router.post("/re-evaluate", reEvaluateSubmission);

// ✏️ Facilitator/Admin review & override score/feedback
router.patch("/results/:resultId/review", reviewEvaluationResult);

// 📢 Publish / Unpublish evaluation results to students
router.post("/publish", publishEvaluationResults);

// 🤖 Generate test cases
router.post("/generate-test-cases", generateTestCases);

// 🧪 Power BI Stage A/B Reference Pack & Dry Run
router.post("/powerbi/extract-reference-pack", extractPowerBiRefPack);
router.post("/powerbi/dry-run", dryRunPowerBi);

// 🤖 Generate rubric
router.post("/generate-rubric", generateRubric);

// 📋 Get available evaluators
router.get("/evaluators", getAvailableEvaluators);

// 📊 Get latest evaluation by assignment
router.get("/by-assignment/:assignmentId", getLatestEvaluationByAssignment);

// 📊 Get results (with pending generated) by assignment ID
router.get("/assignment/:assignmentId/results", getResultsByAssignment);

// 🔄 Sync evaluation status
router.get("/sync/:id", syncEvaluationStatus);

// 📊 Get results by evaluationId
router.get("/:id", getEvaluationResults);

module.exports = router;
