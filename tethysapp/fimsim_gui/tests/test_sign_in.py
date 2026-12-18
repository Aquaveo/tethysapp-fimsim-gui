"""Sign-in / sign-out wiring, checked without a portal.

controllers.py and the template need a full Tethys portal to import or
render, so tests.py (run with ``tethys test``) checks the real responses.
This file guards the same wiring in the standalone suite, so dropping
``never_cache`` or the login gate, or losing a data-* attribute, fails here.
"""
import ast
from pathlib import Path

APP = Path(__file__).resolve().parents[1]


def _home_decorators():
    tree = ast.parse((APP / "controllers.py").read_text())
    home = next(n for n in tree.body
                if isinstance(n, ast.FunctionDef) and n.name == "home")
    return home.decorator_list


def test_home_needs_a_login_and_is_never_cached():
    outer, inner = _home_decorators()
    assert isinstance(outer, ast.Call) and outer.func.id == "controller"
    login = {k.arg: k.value.value for k in outer.keywords}["login_required"]
    assert login is True
    # never_cache sits under the login check, as in FIMeval
    assert isinstance(inner, ast.Name) and inner.id == "never_cache"


def test_the_shell_gets_the_user_and_the_logout_route():
    html = (APP / "templates" / "fimsim_gui" / "index.html").read_text()
    assert 'data-username="{{ request.user.username }}"' in html
    assert "data-logout-url=\"{% url 'accounts:logout' %}\"" in html
