import { createRequire } from 'module';
import fs from 'fs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const URL = (process.env.MR_URL || 'https://localhost:6800/').replace(/\/?$/, '/');
const bin = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].find((p) => fs.existsSync(p));
if (!bin) throw new Error('No chromium binary');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) passed++;
  else {
    failed++;
    console.error('  ✗ FAIL:', msg);
  }
}

const browser = await puppeteer.launch({
  executablePath: bin,
  headless: 'new',
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors'],
});

const pageErrors = [];
let dialogFired = 0;

try {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('dialog', async (d) => {
    dialogFired++;
    await d.dismiss();
  });

  await page.setViewport({ width: 951, height: 585, isMobile: true, hasTouch: true, isLandscape: true });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 15000 });

  // Enter simulated room state (no production messages emitted to server)
  await page.evaluate(() => {
    document.getElementById('lobby').classList.add('hidden');
    const room = document.getElementById('room');
    room.classList.remove('hidden', 'no-channel');
    // Set user & channel state for client-side chat UX verification
    userName = 'MeUser';
    currentChannel = { id: 'probe', name: 'TestCh', owner: 'MeUser', users: ['MeUser', 'Alice', 'Bob'] };
    chatToolbar.classList.remove('hidden');
    clearChatMessages();
  });

  // 1. Version tag check
  const ver = await page.$eval('#appVersionTag', (e) => e.textContent.trim());
  assert(ver === (process.env.MR_EXPECTED_VERSION || 'v3.12.0'), `Version badge is v3.8.1 (got ${ver})`);

  // 2. History mention must NOT trigger badge or toast
  console.log('▶ 1. History mention isolation + Normal/Mention layered unread badge');
  const histRes = await page.evaluate(() => {
    addChatMessage({ id: 'h1', user: 'Alice', message: 'Hi @MeUser from history', time: '10:00', type: 'text' }, { isHistory: true });
    const badge = document.getElementById('mentionBadge');
    const toast = document.getElementById('__chatToast');
    const msg = document.querySelector('[data-msg-id="h1"]');
    return {
      hasMentionHighlight: msg?.classList.contains('mention-me'),
      badgeHidden: badge.classList.contains('hidden'),
      toastVisible: !!(toast && toast.classList.contains('visible')),
    };
  });
  assert(histRes.hasMentionHighlight, 'History @mention retains visual highlight');
  assert(histRes.badgeHidden && !histRes.toastVisible, `History @mention does NOT trigger badge/toast (${JSON.stringify(histRes)})`);

  // 3. Normal unread badge -> Mention upgrade -> Clear on open
  const unreadRes = await page.evaluate(() => {
    // Chat panel is closed on 951x585
    addChatMessage({ id: 'm1', user: 'Bob', message: 'Hello everyone', time: '10:01', type: 'text' }, { isHistory: false });
    const badge = document.getElementById('mentionBadge');
    const step1 = { hidden: badge.classList.contains('hidden'), text: badge.textContent, hasMention: badge.classList.contains('has-mention') };

    addChatMessage({ id: 'm2', user: 'Alice', message: 'Hey @MeUser look here', time: '10:02', type: 'text' }, { isHistory: false });
    const step2 = { hidden: badge.classList.contains('hidden'), text: badge.textContent, hasMention: badge.classList.contains('has-mention') };
    return { step1, step2 };
  });
  assert(!unreadRes.step1.hidden && unreadRes.step1.text === '1' && !unreadRes.step1.hasMention, `Normal unread shows count=1 without red mention (${JSON.stringify(unreadRes.step1)})`);
  assert(!unreadRes.step2.hidden && unreadRes.step2.text === '@2' && unreadRes.step2.hasMention, `Mention upgrades badge to @2 with red highlight (${JSON.stringify(unreadRes.step2)})`);

  // Open chat drawer -> clears badge, hides onlineUsersSection, shows #mobileMembersBtn
  await page.evaluate(() => expandMobileChat());
  await new Promise((r) => setTimeout(r, 150));
  const openDrawerState = await page.evaluate(() => ({
    badgeHidden: document.getElementById('mentionBadge').classList.contains('hidden'),
    onlineHidden: getComputedStyle(document.getElementById('onlineUsersSection')).display === 'none',
    membersBtnVisible: getComputedStyle(document.getElementById('mobileMembersBtn')).display !== 'none',
    membersCount: document.getElementById('mobileMembersBadge').textContent,
    sheetHintHidden: getComputedStyle(document.getElementById('chatSheetHint')).display === 'none',
  }));
  assert(openDrawerState.badgeHidden, 'Opening chat clears unread badge');
  assert(openDrawerState.onlineHidden && openDrawerState.membersBtnVisible, `Landscape drawer hides onlineUsersSection & shows #mobileMembersBtn (${JSON.stringify(openDrawerState)})`);
  assert(openDrawerState.membersCount === '3', `Members badge shows 3 (got ${openDrawerState.membersCount})`);
  assert(openDrawerState.sheetHintHidden, 'Obsolete chatSheetHint is hidden');

  // 4. Safe Markdown + URL + Mention + XSS escaping
  console.log('▶ 2. Safe Markdown, clickable links, inline @mention, and XSS prevention');
  const mdRes = await page.evaluate(() => {
    window.__xss = 0;
    addChatMessage({
      id: 'md1',
      user: 'MeUser',
      message: '**Bold** *Italic* ~~Strike~~ `code()` https://onkn.cn @MeUser <img src=x onerror="window.__xss=1">',
      time: '10:03',
      type: 'text',
    }, { isHistory: false });
    const el = document.querySelector('[data-msg-id="md1"] .chat-message-content');
    return {
      strong: el.querySelector('strong')?.textContent,
      em: el.querySelector('em')?.textContent,
      del: el.querySelector('del')?.textContent,
      code: el.querySelector('code.chat-md-code')?.textContent,
      linkHref: el.querySelector('a.chat-md-link')?.getAttribute('href'),
      mentionMe: el.querySelector('span.chat-md-mention.me')?.textContent,
      imgCount: el.querySelectorAll('img').length,
      xss: window.__xss,
    };
  });
  assert(mdRes.strong === 'Bold', `Markdown bold rendered (${mdRes.strong})`);
  assert(mdRes.em === 'Italic', `Markdown italic rendered (${mdRes.em})`);
  assert(mdRes.del === 'Strike', `Markdown strike rendered (${mdRes.del})`);
  assert(mdRes.code === 'code()', `Markdown inline code rendered (${mdRes.code})`);
  assert(mdRes.linkHref === 'https://onkn.cn', `Auto-link rendered (${mdRes.linkHref})`);
  assert(mdRes.mentionMe === '@MeUser', `Inline @mention.me highlighted (${mdRes.mentionMe})`);
  assert(mdRes.imgCount === 0 && mdRes.xss === 0, `XSS payload safely escaped (${JSON.stringify(mdRes)})`);

  // 5. Smart Auto-Scroll + Floating New Messages Pill
  console.log('▶ 3. Smart auto-scroll & floating new-message jump pill');
  const scrollRes = await page.evaluate(() => {
    for (let i = 0; i < 25; i++) {
      addChatMessage({ id: 'fill_' + i, user: 'Bob', message: 'History filler line ' + i + '\nsecond line', time: '10:04', type: 'text' }, { isHistory: true });
    }
    const list = document.getElementById('chatMessages');
    // Scroll to top to read history
    list.scrollTop = 0;
    const beforeTop = list.scrollTop;
    addChatMessage({ id: 'new1', user: 'Alice', message: 'New msg 1 while reading', time: '10:05', type: 'text' }, { isHistory: false });
    addChatMessage({ id: 'new2', user: 'Alice', message: 'New msg 2 while reading', time: '10:05', type: 'text' }, { isHistory: false });
    const pill = document.getElementById('chatNewMsgBtn');
    const pillText = document.getElementById('chatNewMsgText').textContent;
    const afterTop = list.scrollTop;
    return { beforeTop, afterTop, pillVisible: !pill.classList.contains('hidden'), pillText, maxScroll: list.scrollHeight - list.clientHeight };
  });
  assert(scrollRes.maxScroll > 100, `Message list is scrollable (maxScroll=${scrollRes.maxScroll})`);
  assert(scrollRes.afterTop === scrollRes.beforeTop, `New messages do NOT yank scroll when reading history (${scrollRes.beforeTop} -> ${scrollRes.afterTop})`);
  assert(scrollRes.pillVisible && scrollRes.pillText.includes('2'), `Floating new-msg pill visible with count 2 (${JSON.stringify(scrollRes)})`);
  await page.click('#chatNewMsgBtn');
  await new Promise((r) => setTimeout(r, 250));
  const afterPillClick = await page.$eval('#chatNewMsgBtn', (e) => e.classList.contains('hidden'));
  assert(afterPillClick, 'Clicking #chatNewMsgBtn hides pill');

  // 6. Send button empty state, expand button persistence, clear without confirm, mobile Enter newline
  console.log('▶ 4. Input UX: empty send state, expand persistence, clear without confirm, mobile Enter');
  const inputUx = await page.evaluate(() => {
    const inp = document.getElementById('chatInput');
    const sendBtn = document.getElementById('chatSendBtn');
    const expBtn = document.getElementById('toolbarExpandBtn');
    const emptyBefore = sendBtn.classList.contains('is-empty');

    expBtn.click();
    const expActive = expBtn.classList.contains('active');
    const expNoBlue = !expBtn.style.color;
    inp.value = 'Line 1';
    inp.dispatchEvent(new Event('input'));
    const heightAfterTyping = inp.style.height;
    const emptyWithText = sendBtn.classList.contains('is-empty');

    // Mobile Enter should NOT preventDefault (lets newline happen)
    const ev = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    inp.dispatchEvent(ev);
    const enterDefaultPrevented = ev.defaultPrevented;

    // Clear button clears without confirm & resets expanded + empty state
    document.getElementById('toolbarClearBtn').click();
    return {
      emptyBefore,
      expActive,
      expNoBlue,
      heightAfterTyping,
      emptyWithText,
      enterDefaultPrevented,
      valAfterClear: inp.value,
      expAfterClear: inp.classList.contains('expanded'),
      emptyAfterClear: sendBtn.classList.contains('is-empty'),
    };
  });
  assert(inputUx.emptyBefore && !inputUx.emptyWithText && inputUx.emptyAfterClear, `Send button empty state syncs (${JSON.stringify(inputUx)})`);
  assert(inputUx.expActive && inputUx.expNoBlue && inputUx.heightAfterTyping === '120px', `Expand button stays 120px & no blue inline color (${JSON.stringify(inputUx)})`);
  assert(!inputUx.enterDefaultPrevented, 'Mobile Enter allows newline instead of forcing send');
  assert(inputUx.valAfterClear === '' && !inputUx.expAfterClear, 'Clear button resets input & expanded state without confirm');

  // 7. Live @ autocomplete (filters keyword, excludes self!)
  console.log('▶ 5. Live @ autocomplete excluding self');
  const atRes = await page.evaluate(() => {
    const inp = document.getElementById('chatInput');
    inp.value = 'Hello @al';
    inp.selectionStart = inp.selectionEnd = inp.value.length;
    inp.dispatchEvent(new Event('input'));
    const panel = document.getElementById('chatAtPanel');
    const items = Array.from(panel.querySelectorAll('.at-item span:last-child')).map((s) => s.textContent);
    const open = !panel.classList.contains('hidden');
    // Click first candidate
    panel.querySelector('.at-item')?.click();
    return { open, items, finalVal: inp.value, closedAfterPick: panel.classList.contains('hidden') };
  });
  assert(atRes.open && atRes.items.length === 1 && atRes.items[0] === 'Alice', `Live @al filters to ['Alice'] excluding self (${JSON.stringify(atRes)})`);
  assert(atRes.finalVal === 'Hello @Alice ' && atRes.closedAfterPick, `Picking @Alice replaces @al cleanly (${JSON.stringify(atRes)})`);

  // 8. Message actions: Copy button + Two-Tap inline recall (NO native confirm!)
  console.log('▶ 6. Copy action & two-tap inline recall without native confirm');
  const actionRes = await page.evaluate(() => {
    const msg = document.querySelector('[data-msg-id="md1"]');
    const copyBtn = msg.querySelector('.chat-msg-action-btn');
    const delBtn = msg.querySelector('.chat-message-delete');
    delBtn.click(); // 1st tap arms inline confirmation
    return {
      hasCopy: !!copyBtn,
      hasDel: !!delBtn,
      armed: delBtn.classList.contains('confirm-armed'),
      armedText: delBtn.textContent,
    };
  });
  assert(actionRes.hasCopy && actionRes.hasDel, 'Own text message has Copy + Recall buttons');
  assert(actionRes.armed && actionRes.armedText === '确认撤回', `First recall tap arms inline confirm pill (${JSON.stringify(actionRes)})`);

  // 9. Landscape right-drawer swipe-to-close (no stuck 150px sliver!)
  console.log('▶ 7. Landscape right-drawer swipe-to-close');
  const swipeClose = await page.evaluate(() => {
    const cp = document.getElementById('chatPanel');
    const mkTouch = (x, y) => ({ clientX: x, clientY: y, identifier: 1, target: cp });
    const ts = new Event('touchstart', { bubbles: true, cancelable: true });
    ts.touches = [mkTouch(680, 260)];
    cp.dispatchEvent(ts);

    const tm1 = new Event('touchmove', { bubbles: true, cancelable: true });
    tm1.touches = [mkTouch(710, 262)];
    document.dispatchEvent(tm1);

    const tm2 = new Event('touchmove', { bubbles: true, cancelable: true });
    tm2.touches = [mkTouch(770, 264)];
    document.dispatchEvent(tm2);

    const te = new Event('touchend', { bubbles: true, cancelable: true });
    document.dispatchEvent(te);

    return {
      expanded: cp.classList.contains('mobile-expanded'),
      inlineWidth: cp.style.width,
    };
  });
  assert(!swipeClose.expanded && swipeClose.inlineWidth === '', `Right-swipe closes landscape drawer cleanly without stuck inline width (${JSON.stringify(swipeClose)})`);

  assert(dialogFired === 0, `Zero native alert/confirm dialogs fired (got ${dialogFired})`);
  assert(pageErrors.length === 0, `Zero JS pageerrors (got ${pageErrors.length}: ${pageErrors.join('; ')})`);

  console.log(`\n══════════════════════════════════════════`);
  console.log(`CHAT v3.1.0 RESULT: ${passed} passed, ${failed} failed`);
  console.log(`══════════════════════════════════════════`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await browser.close();
}
