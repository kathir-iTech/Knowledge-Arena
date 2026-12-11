import BattleRoomLoader from '@/components/quiz/BattleRoomLoader';

export default function QuizPage() {
  return (
    <main id="main-content" tabIndex={-1} className="focus:outline-none">
      <BattleRoomLoader />
    </main>
  );
}
