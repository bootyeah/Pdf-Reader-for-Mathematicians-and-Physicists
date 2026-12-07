"""Backward compatibility root entry point. Delegates to app.server."""
import sys

from app import server as _app_server

sys.modules[__name__] = _app_server

if __name__ == '__main__':
    sys.exit(_app_server.main())
