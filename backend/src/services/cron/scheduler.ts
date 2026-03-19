export function startCronScheduler(): void {
  console.log("[cron] scheduler started — no jobs registered yet");
  // TODO: register cron jobs here
  // Example with node-cron:
  //   cron.schedule("0 8 * * *", () => jobs.dailyReminder());
}
