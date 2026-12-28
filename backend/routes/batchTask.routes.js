const express = require('express');
const multer = require('multer');
const verifyToken = require('../middlewares/verfiyToken');
const isAdminOrFacilitator = require('../middlewares/isAdminOrFacilitator');
const isStudent = require('../middlewares/isStudent');
const controller = require('../controllers/batchTask.controller');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });

// Admin & Facilitator routes
router.get('/manage', verifyToken, isAdminOrFacilitator, controller.manageTasks);
router.post('/preview-students', verifyToken, isAdminOrFacilitator, controller.previewStudents);
router.post('/', verifyToken, isAdminOrFacilitator, controller.createTask);
router.get('/:id/manage-detail', verifyToken, isAdminOrFacilitator, controller.getManageDetail);
router.patch('/:id', verifyToken, isAdminOrFacilitator, controller.updateTask);
router.delete('/:id', verifyToken, isAdminOrFacilitator, controller.deleteTask);
router.get('/:id/pre-publish', verifyToken, isAdminOrFacilitator, controller.prePublishCheck);
router.post('/:id/publish', verifyToken, isAdminOrFacilitator, controller.publishOrSchedule);
router.post('/:id/evaluate', verifyToken, isAdminOrFacilitator, controller.runEvaluation);
router.post('/:id/evaluate/stop', verifyToken, isAdminOrFacilitator, controller.stopEvaluation);
router.get('/:id/results', verifyToken, isAdminOrFacilitator, controller.getTaskResults);
router.get('/:id/results/:submissionId', verifyToken, isAdminOrFacilitator, controller.getTaskResultDetail);
router.patch('/:id/results/:resultId', verifyToken, isAdminOrFacilitator, controller.reviewTaskResult);
router.post('/:id/results/publish', verifyToken, isAdminOrFacilitator, controller.publishResults);
router.get('/:id/groups', verifyToken, isAdminOrFacilitator, controller.getGroups);
router.post('/:id/groups/auto-build', verifyToken, isAdminOrFacilitator, controller.buildGroups);
router.post('/:id/groups/save', verifyToken, isAdminOrFacilitator, controller.saveGroups);
router.post('/:id/groups/move-member', verifyToken, isAdminOrFacilitator, controller.moveGroupMember);
router.post('/:id/statements', verifyToken, isAdminOrFacilitator, controller.addStatement);
router.post('/:id/allocate-statements', verifyToken, isAdminOrFacilitator, controller.allocateStatements);
router.post('/:id/judge-review', verifyToken, isAdminOrFacilitator, controller.submitJudgeReview);
router.get('/:id/leaderboard', verifyToken, controller.leaderboard);
router.post('/:id/quiz-questions', verifyToken, isAdminOrFacilitator, controller.addQuizQuestions);
router.post('/:id/quiz-sessions', verifyToken, isAdminOrFacilitator, controller.startQuizSession);

// Student routes
router.get('/student/overview', verifyToken, isStudent, controller.getStudentOverview);
router.get('/:id/student', verifyToken, isStudent, controller.getStudentDetail);
router.post('/:id/attempts', verifyToken, isStudent, controller.startAttempt);
router.post('/:id/upload-submission', verifyToken, isStudent, upload.single('file'), controller.uploadSubmissionFile);
router.post('/:id/submit', verifyToken, isStudent, controller.submitWork);
router.patch('/:id/complete', verifyToken, isStudent, controller.toggleCompleted);
router.post('/:id/results/:resultId/recheck', verifyToken, isStudent, controller.requestRecheck);
router.post('/quiz-sessions/:sessionId/join', verifyToken, isStudent, controller.joinQuizSession);
router.post('/quiz-sessions/:sessionId/answer', verifyToken, isStudent, controller.saveQuizAnswer);
router.post('/quiz-sessions/:sessionId/submit', verifyToken, isStudent, controller.submitQuizAttempt);

module.exports = router;
