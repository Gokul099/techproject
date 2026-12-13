import uvicorn

from backend.config import app_config
from backend.main import app


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=app_config.port)
