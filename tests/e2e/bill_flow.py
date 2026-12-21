"""分帳建房流程的 Playwright 瀏覽器測試（使用假 API 資料，不連真實資料庫）。"""

import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright, expect


PORT = int(os.environ.get("E2E_PORT", "3105"))
BASE_URL = os.environ.get("BASE_URL", f"http://127.0.0.1:{PORT}")
SCREENSHOT_DIR = os.environ.get("SAVE_SCREENSHOTS", "")


MOCK_599_BILL = {
    "room": {"code": "TST599", "name": "蝦蝦兩人餐", "type": "bill", "status": "open"},
    "questions": [],
    "bill": {
        "members": [
            {"id": "m-a", "name": "甲", "isPayer": True, "roundUp": False, "canRoundUp": False, "paidAt": None, "amount": 299},
            {"id": "m-b", "name": "乙", "isPayer": False, "roundUp": False, "canRoundUp": False, "paidAt": None, "amount": 300},
        ],
        "items": [
            {
                "id": "i-1",
                "name": "白蝦",
                "price": 599,
                "splitMode": "equal",
                "shares": {"m-a": 299.5, "m-b": 299.5},
                "weights": {"m-a": 1, "m-b": 1},
            }
        ],
        "payerMemberId": "m-a",
        "serviceFeePct": 0,
        "payment": None,
        "subtotal": 599,
        "serviceFee": 0,
        "total": 599,
    },
}

MOCK_100_BILL = {
    "room": {"code": "TSTXYZ", "name": "火鍋聚餐", "type": "bill", "status": "open"},
    "questions": [],
    "bill": {
        "members": [
            {"id": "m-a", "name": "甲", "isPayer": True, "roundUp": False, "canRoundUp": False, "paidAt": None, "amount": 33},
            {"id": "m-b", "name": "乙", "isPayer": False, "roundUp": True, "canRoundUp": True, "paidAt": None, "amount": 34},
            {"id": "m-c", "name": "丙", "isPayer": False, "roundUp": False, "canRoundUp": True, "paidAt": None, "amount": 33},
        ],
        "items": [
            {
                "id": "i-1",
                "name": "鍋底",
                "price": 100,
                "splitMode": "equal",
                "shares": {"m-a": 33.33, "m-b": 33.33, "m-c": 33.33},
                "weights": {"m-a": 1, "m-b": 1, "m-c": 1},
            }
        ],
        "payerMemberId": "m-a",
        "serviceFeePct": 0,
        "payment": None,
        "subtotal": 100,
        "serviceFee": 0,
        "total": 100,
    },
}


def wait_for_server(url: str, timeout_sec: float = 45.0) -> None:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2):
                return
        except Exception:
            time.sleep(0.5)
    raise RuntimeError(f"Server did not start at {url} within {timeout_sec}s")


def launch_browser(p):
    try:
        return p.chromium.launch()
    except Exception:
        return p.chromium.launch(channel="chrome")


def install_mock_routes(page, captured_payloads: list):
    def handle_route(route):
        req = route.request
        url = req.url
        if "/api/templates" in url:
            route.fulfill(status=200, content_type="application/json", body=json.dumps({"templates": []}))
        elif "/api/rooms" in url and req.method == "POST":
            body = json.loads(req.post_data or "{}")
            captured_payloads.append(body)
            route.fulfill(
                status=201,
                content_type="application/json",
                body=json.dumps({
                    "room": {"code": "TSTXYZ", "name": body.get("name", ""), "type": "bill", "status": "open"},
                    "ownerKey": "mock-owner-key-1234567890",
                }),
            )
        elif "/api/rooms/TST599/manage" in url:
            route.fulfill(status=200, content_type="application/json", body=json.dumps(MOCK_599_BILL))
        elif "/api/rooms/TST599" in url:
            route.fulfill(status=200, content_type="application/json", body=json.dumps(MOCK_599_BILL))
        elif "/api/rooms/TSTXYZ/manage" in url:
            route.fulfill(status=200, content_type="application/json", body=json.dumps(MOCK_100_BILL))
        elif "/api/rooms/TSTXYZ" in url:
            route.fulfill(status=200, content_type="application/json", body=json.dumps(MOCK_100_BILL))
        else:
            route.continue_()

    page.route("**/api/**", handle_route)


def maybe_shot(page, filename: str) -> None:
    if not SCREENSHOT_DIR:
        return
    Path(SCREENSHOT_DIR).mkdir(parents=True, exist_ok=True)
    page.wait_for_timeout(300)
    page.screenshot(path=str(Path(SCREENSHOT_DIR) / filename), full_page=True)


def run_599_flow(browser) -> None:
    context = browser.new_context(viewport={"width": 390, "height": 844})
    page = context.new_page()
    captured = []
    install_mock_routes(page, captured)

    page.goto(f"{BASE_URL}/new", wait_until="networkidle")
    page.get_by_role("button", name="分帳").click()

    # Step 1: 品項
    expect(page.get_by_role("heading", name="品項")).to_be_visible()
    page.locator("#bill-room-name").fill("蝦蝦兩人餐")
    page.get_by_label("品項名稱").fill("白蝦")
    page.get_by_label("品項價格").fill("599")
    page.get_by_role("button", name="新增").click()
    expect(page.get_by_text("白蝦")).to_be_visible()

    # 按下一步再按畫面上一頁，確認品項與房間名都還在
    page.get_by_role("button", name="下一步").click()
    expect(page.get_by_role("heading", name="名單")).to_be_visible()
    page.get_by_role("button", name="上一頁").click()
    expect(page.get_by_role("heading", name="品項")).to_be_visible()
    expect(page.locator("#bill-room-name")).to_have_value("蝦蝦兩人餐")
    expect(page.get_by_text("白蝦")).to_be_visible()

    # Step 2: 名單
    page.get_by_role("button", name="下一步").click()
    page.get_by_label("新增名字").fill("甲")
    page.get_by_role("button", name="新增").click()
    page.get_by_label("新增名字").fill("乙")
    page.get_by_role("button", name="新增").click()
    expect(page.get_by_text("甲")).to_be_visible()
    expect(page.get_by_text("乙")).to_be_visible()

    # 按下一步再用瀏覽器返回鍵回名單，確認資料還在
    page.get_by_role("button", name="下一步").click()
    expect(page.get_by_role("heading", name="分帳")).to_be_visible()
    page.go_back()
    expect(page.get_by_role("heading", name="名單")).to_be_visible()
    expect(page.get_by_text("甲")).to_be_visible()
    expect(page.get_by_text("乙")).to_be_visible()

    # Step 3: 分帳（展開白蝦顯示 299.5 與 299.5）
    page.get_by_role("button", name="下一步").click()
    page.get_by_role("button", name="白蝦").click()
    expect(page.get_by_text("299.5")).to_have_count(2)
    maybe_shot(page, "599-create-split.png")

    # Step 4: 確認明細（無人被捨去，不出現無條件進位）
    page.get_by_role("button", name="下一步").click()
    expect(page.get_by_role("heading", name="確認明細")).to_be_visible()
    expect(page.get_by_role("checkbox", name="無條件進位")).to_have_count(0)
    expect(page.get_by_text("299", exact=True)).to_be_visible()
    expect(page.get_by_text("300", exact=True)).to_be_visible()
    maybe_shot(page, "599-create-confirm.png")

    # 房主頁展開白蝦顯示 299.5 與 299.5
    page.goto(f"{BASE_URL}/manage/TST599?k=mock-owner-key-1234567890", wait_until="networkidle")
    page.get_by_role("button", name="白蝦").click()
    expect(page.get_by_text("299.5")).to_have_count(2)
    maybe_shot(page, "599-manage.png")

    # 付錢的人帳單頁（選乙）顯示 299.5 與合計 300
    page.goto(f"{BASE_URL}/r/TST599", wait_until="networkidle")
    page.get_by_role("radio", name="乙").click()
    expect(page.get_by_text("299.5", exact=True)).to_be_visible()
    expect(page.get_by_text("300", exact=True)).to_be_visible()
    maybe_shot(page, "599-bill.png")

    context.close()
    print("PASS: 599/2 flow")


def run_100_flow(browser) -> None:
    context = browser.new_context(viewport={"width": 390, "height": 844})
    page = context.new_page()
    captured = []
    install_mock_routes(page, captured)

    page.goto(f"{BASE_URL}/new", wait_until="networkidle")
    page.get_by_role("button", name="分帳").click()

    # Step 1: 品項
    page.locator("#bill-room-name").fill("火鍋聚餐")
    page.get_by_label("品項名稱").fill("鍋底")
    page.get_by_label("品項價格").fill("100")
    page.get_by_role("button", name="新增").click()
    page.get_by_role("button", name="下一步").click()

    # Step 2: 名單
    for name in ("甲", "乙", "丙"):
        page.get_by_label("新增名字").fill(name)
        page.get_by_role("button", name="新增").click()
    page.get_by_role("button", name="下一步").click()

    # Step 3: 分帳（33.33 x 3）
    page.get_by_role("button", name="鍋底").click()
    expect(page.get_by_text("33.33")).to_have_count(3)
    page.get_by_role("button", name="下一步").click()

    # Step 4: 確認明細
    expect(page.get_by_role("heading", name="確認明細")).to_be_visible()
    expect(page.get_by_text("缺額 0.67")).to_be_visible()
    page.get_by_role("button", name="差額處理").click()
    persons = page.get_by_role("checkbox")
    expect(persons).to_have_count(2)

    # 付款人吸收（預設）：甲 34、乙 33、丙 33
    expect(page.get_by_role("radio", name="付款人吸收")).to_have_attribute("aria-checked", "true")

    # 補到沒有缺額：名單前面的乙多付，甲 33、乙 34、丙 33
    page.get_by_role("radio", name="補到沒有缺額").click()
    expect(persons.nth(0)).to_have_attribute("aria-checked", "true")
    expect(persons.nth(1)).to_have_attribute("aria-checked", "false")
    expect(page.get_by_text("34", exact=True)).to_be_visible()
    maybe_shot(page, "100-create-confirm.png")

    # 被捨去的人都多付：乙丙各 34，甲 32
    page.get_by_role("radio", name="被捨去的人都多付").click()
    expect(persons.nth(0)).to_have_attribute("aria-checked", "true")
    expect(persons.nth(1)).to_have_attribute("aria-checked", "true")
    expect(page.get_by_text("32", exact=True)).to_be_visible()

    # 逐人改成只有丙多付：方式變成自訂
    persons.nth(0).click()
    expect(persons.nth(0)).to_have_attribute("aria-checked", "false")
    expect(persons.nth(1)).to_have_attribute("aria-checked", "true")
    expect(page.get_by_text("自訂")).to_be_visible()

    # 畫面上一頁再下一步，確認選擇還在
    page.get_by_role("button", name="上一頁").click()
    expect(page.get_by_role("heading", name="分帳")).to_be_visible()
    page.get_by_role("button", name="下一步").click()
    page.get_by_role("button", name="差額處理").click()
    expect(page.get_by_role("checkbox").nth(1)).to_have_attribute("aria-checked", "true")
    expect(page.get_by_role("checkbox").nth(0)).to_have_attribute("aria-checked", "false")

    # 瀏覽器返回鍵再前進，確認選擇還在
    page.go_back()
    expect(page.get_by_role("heading", name="分帳")).to_be_visible()
    page.go_forward()
    page.get_by_role("button", name="差額處理").click()
    expect(page.get_by_role("checkbox").nth(1)).to_have_attribute("aria-checked", "true")

    # 儲存並驗證 payload 帶出丙 roundUp: true
    page.get_by_role("button", name="儲存").click()
    page.wait_for_timeout(400)
    assert len(captured) == 1, f"Expected 1 POST /api/rooms call, got {len(captured)}"
    members = captured[0]["members"]
    assert members == [
        {"name": "甲"},
        {"name": "乙"},
        {"name": "丙", "roundUp": True},
    ], f"Unexpected members payload: {members}"

    # 房主頁展開鍋底顯示 33.33
    page.goto(f"{BASE_URL}/manage/TSTXYZ?k=mock-owner-key-1234567890", wait_until="networkidle")
    page.get_by_role("button", name="鍋底").click()
    expect(page.get_by_text("33.33")).to_have_count(3)
    maybe_shot(page, "100-manage.png")

    # 付錢的人帳單頁（選乙）顯示 33.33 與合計 34
    page.goto(f"{BASE_URL}/r/TSTXYZ", wait_until="networkidle")
    page.get_by_role("radio", name="乙").click()
    expect(page.get_by_text("33.33", exact=True)).to_be_visible()
    expect(page.get_by_text("34", exact=True)).to_be_visible()
    maybe_shot(page, "100-bill.png")

    context.close()
    print("PASS: 100/3 flow")


def main() -> int:
    server = None
    if "BASE_URL" not in os.environ:
        server = subprocess.Popen(
            ["npx", "next", "dev", "-p", str(PORT), "-H", "127.0.0.1"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            shell=os.name == "nt",
        )
    try:
        wait_for_server(BASE_URL)
        with sync_playwright() as p:
            browser = launch_browser(p)
            try:
                run_599_flow(browser)
                run_100_flow(browser)
            finally:
                browser.close()
        return 0
    finally:
        if server is not None:
            server.terminate()
            try:
                server.wait(timeout=5)
            except Exception:
                server.kill()


if __name__ == "__main__":
    sys.exit(main())
