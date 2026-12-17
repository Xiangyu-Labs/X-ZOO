/** Only wrap reads that precede the call to the provider. */
export class NotificationPreparationError extends Error {}
export async function prepare<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    throw new NotificationPreparationError('通知准备失败，稍后重试', { cause: error });
  }
}
