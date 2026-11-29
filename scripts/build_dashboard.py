"""Build the standalone dashboard served by every distribution."""

import argparse
from html import escape
import json
from pathlib import Path
import re
import sys


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "dashboard_src"
OUTPUT = ROOT / "dashboard.html"
sys.path.insert(0, str(ROOT))

import wb_channels


DIRECTIVE = re.compile(r"^([ \t]*)<!-- @(include|channels) ([\w./-]+) -->\n", re.MULTILINE)


def channel_markup(section, indent):
    if section == "manifest":
        return "const CHANNEL_DEFINITIONS = %s;\n" % json.dumps(wb_channels.panel_catalog(), ensure_ascii=False)

    rows = []
    for channel in wb_channels.CHANNELS:
        control = escape(channel.control)
        realm = escape(channel.realm)
        route = escape(channel.route_id)
        label = escape(channel.label)
        if section == "switch-settings":
            row = (f'<label class="channel-setting"><input type="checkbox" id="channel{control}">'
                   f'<span>{label}<code>{route}/</code></span></label>')
        elif section == "runtime":
            template = (SOURCE / "components" / ("runtime-" + channel.adapter + ".html")).read_text(encoding="utf-8")
            row = template.format(control=control, realm=realm, route=route, label=label).rstrip("\n")
        elif section in ("accounts", "gateway", "agents"):
            attributes = f'id="accountsRealm{control}"' if section == "accounts" else f'data-realm="{realm}"'
            if section == "gateway" and channel.adapter == "codearts":
                attributes += f' id="nextGatewayRealm{control}"'
            hidden = "" if channel.settings_default else " hidden"
            row = (f'<button type="button" {attributes} onclick="switchViewRealm(\'{realm}\')"'
                   f' aria-pressed="false"{hidden}>{label}</button>')
        else:
            raise ValueError("Unknown dashboard channel component: " + section)
        rows.extend(indent + line for line in row.splitlines())
    return "\n".join(rows) + "\n"


def assemble():
    def expand(path, visited=()):
        path = path.resolve()
        if SOURCE not in path.parents or path in visited:
            raise ValueError("Invalid dashboard include: " + str(path))

        def replace(match):
            indent, kind, name = match.groups()
            if kind == "channels":
                return channel_markup(name, indent)
            return expand(SOURCE / name, visited + (path,))

        return DIRECTIVE.sub(replace, path.read_text(encoding="utf-8"))

    return assemble_banner(expand(SOURCE / "index.html"))


def assemble_banner(html):
    first, remaining = html.split("\n", 1)
    return first + "\n<!-- Built from dashboard_src by scripts/build_dashboard.py. -->\n" + remaining


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="check that dashboard.html matches its sources")
    args = parser.parse_args()
    built = assemble()
    if args.check:
        if OUTPUT.read_text(encoding="utf-8") != built:
            parser.exit(1, "Run python scripts/build_dashboard.py to regenerate dashboard.html.\n")
    else:
        with OUTPUT.open("w", encoding="utf-8", newline="\n") as output:
            output.write(built)


if __name__ == "__main__":
    main()
