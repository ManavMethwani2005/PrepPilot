const express = require('express');
const router = express.Router();
const {
  getSubjects,
  createSubject,
  updateSubject,
  deleteSubject,
  createTopic,
  updateTopic,
  deleteTopic,
  extractSyllabus,
  importSyllabusTopics,
  extractSyllabusPreview,
  createSubjectWithTopics,
} = require('../controllers/subjectController');
const { protect } = require('../middleware/authMiddleware');
const { handlePdfUpload } = require('../middleware/uploadMiddleware');

// All subject routes require authentication
router.use(protect);

router.route('/')
  .get(getSubjects)
  .post(createSubject);

// Syllabus PDF preview extraction & direct subject creation with topics
router.post('/syllabus/extract-preview', handlePdfUpload, extractSyllabusPreview);
router.post('/syllabus/create-with-topics', createSubjectWithTopics);

router.route('/:id')
  .put(updateSubject)
  .delete(deleteSubject);

// Topics nested under subjects
router.post('/:subjectId/topics', createTopic);
router.put('/topics/:id', updateTopic);
router.delete('/topics/:id', deleteTopic);

// Syllabus PDF extraction & bulk import for existing subject
router.post('/:subjectId/syllabus/extract', handlePdfUpload, extractSyllabus);
router.post('/:subjectId/syllabus/import-topics', importSyllabusTopics);

module.exports = router;
