const dotenv = require('dotenv');
dotenv.config();

const app = require('./app');
const connectDB = require('./config/db');
const { startPeriodicExamCleanup } = require('./services/examCleanupService');

const PORT = process.env.PORT || 5000;

// Connect to MongoDB Atlas / Local
connectDB();

// Start periodic background cleanup for expired Exam Preparation subjects
startPeriodicExamCleanup();

const server = app.listen(PORT, () => {
  console.log(`[PrepPilot Backend] Server running on port ${PORT} in ${process.env.NODE_ENV || 'development'} mode.`);
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (err) => {
  console.error(`[Unhandled Rejection]: ${err.message}`);
});
