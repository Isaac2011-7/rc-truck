"""Shows the demo ride in the browser. It has no link to the truck, so nothing can move."""
import asyncio, json, os, urllib.request, webbrowser
import server

BASE = "http://127.0.0.1:%d/" % server.PORT


def ask(path):
    try:
        return json.load(urllib.request.urlopen(BASE + path, timeout=1))
    except (OSError, ValueError):
        return {}


def show():
    if not os.environ.get("RC_NO_BROWSER"):
        webbrowser.open(BASE + "#demo")


if __name__ == "__main__":
    if ask("health").get("app") == "rc-truck":      # the driving window or another demo already shows the page
        show()
    else:
        if ask("state.json").get("n") == 0:         # an old demo from version 1. Never an old driving window.
            server.close_older()
        print("The demo ride opens in your browser. Close this window when you're done.")
        if not asyncio.run(server.serve(ready=show)):
            raise SystemExit("Another program is using the page's address. Close the old RC truck windows and try again.")
