# SRIDHAR AI

SRIDHAR AI is a single-page chat app served by a small Node.js backend. The backend keeps Groq and Gemini API keys on the server and forwards chat requests to the selected provider.

## Run locally

Use Node.js 18 or newer. Set at least one provider key in your shell, then start the server:

```sh
export GROQ_API_KEY="your-groq-api-key"
# Optional: enable Gemini too.
export GEMINI_API_KEY="your-gemini-api-key"
npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The server binds to `127.0.0.1` by default, so it is only available on the local machine. `PORT` and `HOST` can be set to change the listening address.

Do not commit API keys or expose this server directly to the public internet: its chat endpoint uses the configured provider accounts. For a public deployment, put it behind an authentication layer and suitable usage limits. The built-in per-IP rate limit is only a basic safeguard, not user authentication.
