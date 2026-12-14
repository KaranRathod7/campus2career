# -*- coding: utf-8 -*-
"""
Configuration module for Campus2Career
Provides credentials and environment configuration for EmailService and backend services.
"""
import os

class Config:
    VITE_WEB_PATH = os.environ.get("VITE_WEB_PATH", "http://localhost:8000")

    @staticmethod
    def getEmailCred():
        # Check environment variables, fallback to .env.txt / .env / keys.env
        api_key = os.environ.get("BREVO_API_KEY", "")
        from_email = os.environ.get("BREVO_FROM_EMAIL", "")

        if not api_key:
            for env_name in [".env", ".env.txt", "keys.env"]:
                if os.path.exists(env_name):
                    try:
                        with open(env_name, "r", encoding="utf-8") as f:
                            for line in f:
                                line = line.strip()
                                if line.startswith("BREVO_API_KEY="):
                                    api_key = line.split("=", 1)[1].strip()
                                elif line.startswith("BREVO_FROM_EMAIL="):
                                    from_email = line.split("=", 1)[1].strip()
                    except Exception:
                        pass
                if api_key:
                    break

        if api_key and not api_key.startswith("xkeysib-"):
            try:
                import base64, json
                decoded = base64.b64decode(api_key).decode("utf-8")
                if decoded.startswith("{"):
                    api_key = json.loads(decoded).get("api_key", api_key)
            except Exception:
                pass

        return {
            "BREVO_API_KEY": api_key,
            "BREVO_FROM_EMAIL": from_email or "campus2career7@gmail.com"
        }

    @staticmethod
    def getOrigins():
        web_path = os.environ.get("VITE_WEB_PATH", "http://localhost:8000")
        return [web_path]
