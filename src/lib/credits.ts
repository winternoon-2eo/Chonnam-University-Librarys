/**
 * 만든 이 정보 (수업 결과물 제출용) — 화면 맨 아래와 "누가 만들었어?" 질문에 함께 쓰임
 * 이름·학번은 여기 한 곳만 고치면 전체에 반영됨
 */
export const CREDITS = {
  name: '김원재',
  studentId: '241280',
  course: 'AI독서리터러시',
  semester: '2026학년도 2학기',
  tools: 'Claude Code (Anthropic Claude), Google Gemini API',
};

export const creditLine = () =>
  `만든 이: ${CREDITS.name}(${CREDITS.studentId}) · ${CREDITS.course} · ${CREDITS.semester}`;

export const creditRoleLine = () => `아이디어·기획·프롬프트: ${CREDITS.name} / 구현 도구: ${CREDITS.tools}`;
