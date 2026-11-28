/**
 * Calculates a deterministic priority score for a topic based on:
 * - Urgency (proximity to exam date)
 * - Difficulty (1 to 5)
 * - Confidence gap (6 - confidence level)
 * - Subject priority weight (1 to 5)
 */
const calculateTopicPriority = (topic, subject, targetDate = new Date()) => {
  const isGeneral = subject.studyGoal === 'general' || !subject.examDate;

  let daysUntilExam = null;
  let urgencyScore = 2.0; // Neutral urgency baseline for General Study

  if (!isGeneral) {
    const examDate = new Date(subject.examDate);
    const now = new Date(targetDate);

    // Calculate days remaining until exam
    const diffTime = examDate.getTime() - now.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    daysUntilExam = diffDays;
    if (diffDays <= 0) {
      urgencyScore = 0.5; // Past exam date: lowest urgency without crashing or negative division
    } else {
      urgencyScore = Math.min(10, 10 / diffDays);
    }
  }

  const difficultyScore = Number(topic.difficulty) || 3; // 1 to 5
  const confidenceGapScore = 6 - (Number(topic.confidenceLevel) || 3); // 1 to 5 (Mastered=1, Low=5)
  const subjectWeight = Number(subject.priorityWeight) || 3; // 1 to 5

  // Tuned weights:
  // Urgency: 40%, Confidence Gap: 25%, Difficulty: 20%, Subject Weight: 15%
  const priorityScore =
    (urgencyScore * 0.40) +
    (confidenceGapScore * 0.25) +
    (difficultyScore * 0.20) +
    (subjectWeight * 0.15);

  return {
    priorityScore: parseFloat(priorityScore.toFixed(3)),
    daysUntilExam,
    urgencyScore: parseFloat(urgencyScore.toFixed(2)),
  };
};

module.exports = { calculateTopicPriority };
