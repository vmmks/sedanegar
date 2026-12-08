# صدانگار

تبدیل گفتار فارسی و انگلیسی به نوشتار، روی Cloudflare Worker.

- موتور اصلی: Groq (Whisper large-v3) — پشتیبان: Cloudflare Workers AI
- ذخیره پروژه‌ها: Cloudflare D1
- انتشار خودکار با GitHub Actions

Secrets لازم در GitHub:
`CLOUDFLARE_API_TOKEN`، `CLOUDFLARE_ACCOUNT_ID`، `APP_PASSWORD`، و اختیاری `GROQ_API_KEY`
