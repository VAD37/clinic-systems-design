FROM alpine:3.19

# postgresql-client for pg_dump, rclone for R2 upload, tzdata for cron timezone
RUN apk add --no-cache postgresql16-client rclone tzdata

# Set timezone to Asia/Ho_Chi_Minh so crond fires at correct local time
ENV TZ=Asia/Ho_Chi_Minh

COPY backup.sh /backup.sh
RUN chmod +x /backup.sh

# Register cron job: run backup.sh at 23:00 every day
RUN echo "0 23 * * * /backup.sh >> /var/log/backup.log 2>&1" > /etc/crontabs/root

# Keep container alive with crond in foreground
CMD ["crond", "-f", "-l", "2"]
