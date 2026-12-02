import {
  POLL_FAILED_ALERT_AFTER_MS,
  SustainedFailureAlarm,
} from './sustained-failure-alarm';

describe('SustainedFailureAlarm (DX-087)', () => {
  it('no avisa antes del umbral y avisa una sola vez al pasarlo', () => {
    const alarm = new SustainedFailureAlarm(POLL_FAILED_ALERT_AFTER_MS);
    expect(alarm.failed(0)).toBeNull();
    expect(alarm.failed(60_000)).toBeNull();
    expect(alarm.failed(119_999)).toBeNull();
    expect(alarm.failed(120_000)).toBe(120_000);
    expect(alarm.failed(180_000)).toBeNull();
    expect(alarm.succeeded()).toBe(true);
  });

  it('un éxito reinicia la cuenta: fallos sueltos no suman', () => {
    const alarm = new SustainedFailureAlarm(POLL_FAILED_ALERT_AFTER_MS);
    expect(alarm.failed(0)).toBeNull();
    expect(alarm.succeeded()).toBe(false);
    expect(alarm.failed(100_000)).toBeNull();
    expect(alarm.failed(200_000)).toBeNull();
    expect(alarm.failed(220_000)).toBe(120_000);
  });
});
