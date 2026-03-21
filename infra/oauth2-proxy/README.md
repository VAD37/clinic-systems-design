# oauth2-proxy setup

## Local admin user (htpasswd)

Add entries to `infra/oauth2-proxy/htpasswd` using bcrypt (-B flag):

```bash
# If you have htpasswd installed:
htpasswd -nbB admin 'yourpassword'

# Without htpasswd (Docker):
docker run --rm httpd:alpine htpasswd -nbB admin 'yourpassword'
```

Paste the output line into the file. Restart oauth2-proxy after changes:

```bash
docker compose restart oauth2-proxy
```

## Google OAuth setup

1. Go to https://console.cloud.google.com/apis/credentials
2. Create an OAuth 2.0 Client ID (type: Web application)
3. Add authorised redirect URI: `https://<DOMAIN>/oauth2/callback`
4. Copy Client ID and Client Secret into `.env`

## Cookie secret

Must be exactly 16, 24, or 32 bytes:

```bash
openssl rand -base64 32 | head -c 32 ; echo
```

Paste into `OAUTH2_COOKIE_SECRET` in `.env`.
