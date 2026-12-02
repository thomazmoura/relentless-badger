import { Language } from '../domain/language';
import { OpenTask } from '../domain/models';
import { NotificationSound } from '../domain/notification-sound';

/**
 * Arms and cancels a task's nags. On Android this is AlarmManager; on the web
 * it is timers plus service-worker notifications, which is why the repository
 * only ever talks to this interface.
 */
export interface ReminderScheduler {
  /** (Re)arms the task's next nag at task.nextFireAtMillis. */
  schedule(task: OpenTask): void;
  cancel(taskId: string): void;
  dismissNotification(taskId: string): void;
  /**
   * sound is what the nag rings with; language is what it reads in. It is
   * posted rings times, a ring interval apart.
   */
  showReminder(
    task: OpenTask,
    defaultWaitMinutes: number,
    sound: NotificationSound,
    language: Language,
    rings: number,
  ): void;

  /** Posts the reminder-shaped notification behind the Advanced settings button, rings times. */
  showTestNotification(
    defaultWaitMinutes: number,
    sound: NotificationSound,
    language: Language,
    rings: number,
  ): void;
}

/**
 * Stands in for a task id on the notification fired by the Advanced settings
 * button. No task ever carries it, which is the point: it keeps the test
 * notification out of every taskId-keyed path.
 */
export const TEST_NOTIFICATION_ID = 'badger-test-notification';
