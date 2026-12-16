'use strict';

// Called by ui.js after the key controls and their shared command state exist.
function setupWristModes() {
  const t = labelFor,
    modes = $('inputModes'),
    input = $('vectors');
  const defaults = { arm: 'left', kind: 'rel' };
  const zeros = () => [0, 0, 0, 0, 0, 0];
  const draft = { left: zeros(), right: zeros() };
  const panels = {};
  let plane = 'XYZ',
    drag = null;
  const ranges = { XYZ: 50, RPY: 50 };
  let block = null,
    commands = [],
    problem = '';
  const dualPlaceholder = input.placeholder;
  const available = (s) => s === 'left' || !singleArm();

  function parse() {
    const list = WristCommands.parse(input.value, defaults, locale === 'zh');
    if (singleArm()) {
      const i = list.findIndex(
        (c) => c.mode !== 'single' || !c.poses.left || c.poses.right || 'right' in c.grips,
      );
      if (i >= 0)
        throw new Error(
          t(
            'Action ' + (i + 1) + ' · Single-arm mode accepts left-arm actions only.',
            '第 ' + (i + 1) + ' 个动作 · 单臂模式仅支持左臂动作。',
          ),
        );
    }
    return list;
  }

  function syncArms() {
    const single = singleArm();
    if (single) defaults.arm = 'left';
    // #both contains the left key panel too. showMode owns the container.
    for (const panel of document.querySelectorAll(
      '#both .panel.right, #padArms [data-side="right"]',
    )) {
      panel.hidden = single;
      for (const el of panel.querySelectorAll('button,input')) el.disabled = single;
    }
    for (const b of $('vectorArm').children)
      b.hidden = b.disabled = single && b.dataset.arm !== 'left';
    input.placeholder = single ? 'L 0 0 0 0 0 0 1\nL 0 0 0 0 0 0 0' : dualPlaceholder;
  }
  const present = (s) => draft[s].some((v) => v !== 0);
  const signed = (v) => (v > 0 ? '+' + v : String(v));
  const ready = () =>
    connected &&
    !fatal &&
    !busy &&
    current &&
    !current.end &&
    current.episode === episode &&
    waiting === null &&
    !block;
  const mode = () => modes.dataset.mode;
  Object.assign(phrases, {
    '控制方式': 'Input mode',
    '按键': 'Keys',
    '坐标板': 'Pad',
    '向量': 'Vector',
    '坐标板模式': 'Pad mode',
    '平移 XYZ': 'Move XYZ',
    '旋转 RPY': 'Rotate RPY',
    '六轴清零': 'Zero all',
    '坐标板量程': 'Pad range',
    '吸附轴线': 'Snap to axes',
    '松开即执行': 'Run on release',
    '0 闭合': '0 Close',
    '1 张开': '1 Open',
    '0 闭合 · 1 张开': '0 Close · 1 Open',
    '默认控制臂': 'Default arm',
    '位姿模式': 'Pose mode',
    '相对': 'Relative',
    '绝对': 'Absolute',
    '输入格式': 'Syntax',
    '六维向量或动作块': '6D vector or action chunk',
    '当前位姿': 'Current pose',
    '动作块示例': 'Sample chunk',
    '停止': 'Stop',
    '执行左臂': 'Move left',
    '执行右臂': 'Move right',
    '清零': 'Zero',
  });

  function selectButton(group, attr, val) {
    for (const b of group.querySelectorAll('button')) {
      const active = b.dataset[attr] === String(val);
      b.classList.toggle('on', active);
      b.setAttribute('aria-pressed', String(active));
    }
  }

  function showMode(next) {
    if (block) return;
    cancelDrag();
    modes.dataset.mode = next;
    selectButton(modes, 'input', next);
    for (const el of [$('both'), $('sliders'), document.querySelector('#controls>.title')])
      el.hidden = next !== 'keys';
    $('padView').hidden = next !== 'pad';
    $('vectorView').hidden = next !== 'vector';
    if (next === 'pad') redraw();
    if (next === 'vector') validate();
    paintKeyHints();
  }
  for (const b of modes.children) b.onclick = () => showMode(b.dataset.input);

  // Both the pad and the editor generate the existing world-frame motion protocol.
  function movePad(s) {
    if (!ready() || mode() !== 'pad' || !available(s) || !present(s)) return;
    send('move', { frame: 'world', poses: { [s]: draft[s].slice() } });
  }

  function redraw() {
    // The third Euler channel is called W in the world-frame protocol and
    // Yaw in the display. A mode change never modifies the six deltas.
    const rotation = plane === 'RPY',
      base = rotation ? 3 : 0,
      unit = rotation ? '°' : ' mm';
    const [a, b, c] = rotation ? ['R', 'P', 'Yaw'] : ['X', 'Y', 'Z'];
    const lim = ranges[plane];
    selectButton($('planes'), 'plane', plane);
    selectButton($('gain'), 'gain', lim);
    text('padScale', '±' + lim + unit + ' · ' + lim / 5 + unit + t('/cell', '/格'));
    for (const s of sides) {
      const view = panels[s],
        v = draft[s];
      const px = (i) => 50 * Math.max(-1, Math.min(1, v[base + i] / lim));
      const x = 50 + px(0),
        y = 50 - px(1);
      const name = s === 'left' ? t('Left', '左臂') : t('Right', '右臂');
      const axisLabels = ['−' + a, '+' + a, '+' + b, '−' + b, '+' + c, '−' + c];
      view.axes.forEach((el, i) => {
        if (el.textContent !== axisLabels[i]) el.textContent = axisLabels[i];
      });
      view.board.setAttribute('aria-label', name + ' ' + a + b + ' ±' + lim + unit);
      view.rail.setAttribute('aria-label', name + ' ' + c);
      view.rail.setAttribute('aria-valuemin', -lim);
      view.rail.setAttribute('aria-valuemax', lim);
      view.rail.setAttribute('aria-valuenow', Math.min(lim, Math.max(-lim, v[base + 2])));
      view.rail.setAttribute('aria-valuetext', v[base + 2] + unit);
      view.rail.style.setProperty('--pos', 50 - px(2) + '%');
      view.dot.style.left = x + '%';
      view.dot.style.top = y + '%';
      view.line.setAttribute('x2', x);
      view.line.setAttribute('y2', y);
      for (const [i, node] of view.values.entries()) {
        const label = signed(v[i]),
          value = node.querySelector('b');
        if (value.textContent !== label) value.textContent = label;
        node.classList.toggle('currentAxis', i >= base && i < base + 3);
        node.classList.toggle('changed', !!v[i]);
        node.classList.toggle('offScale', Math.abs(v[i]) > ranges[i < 3 ? 'XYZ' : 'RPY']);
      }
      view.apply.disabled = !available(s) || !present(s);
    }
  }

  function cancelDrag() {
    if (!drag) return;
    const { side, start, id, element } = drag;
    drag = null;
    draft[side] = start;
    if (element.hasPointerCapture(id)) element.releasePointerCapture(id);
    redraw();
  }

  function aim(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const { side, rect, vertical } = drag;
    const point = (n) => {
      const v = Math.min(1, Math.max(-1, n));
      if ($('padSnap').checked && Math.abs(v) < 0.045) return 0;
      return Number((v * ranges[plane]).toFixed(1));
    };
    const i = plane === 'XYZ' ? 0 : 3;
    const up = point(1 - ((e.clientY - rect.top) * 2) / rect.height);
    if (vertical) draft[side][i + 2] = up;
    else {
      draft[side][i] = point(((e.clientX - rect.left) * 2) / rect.width - 1);
      draft[side][i + 1] = up;
    }
    redraw();
  }

  function bindSurface(element, s, vertical) {
    element.onpointerdown = (e) => {
      if (!available(s) || !ready() || !e.isPrimary || e.button !== 0 || drag) return;
      e.preventDefault();
      element.setPointerCapture(e.pointerId);
      drag = {
        side: s,
        element,
        vertical,
        id: e.pointerId,
        start: draft[s].slice(),
        rect: element.getBoundingClientRect(),
      };
      aim(e);
    };
    element.onpointermove = aim;
    element.onpointerup = (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      aim(e);
      drag = null;
      if ($('padQuick').checked) movePad(s);
    };
    element.onlostpointercapture = element.onpointercancel = (e) => {
      if (drag?.id === e.pointerId) cancelDrag();
    };
    element.onkeydown = (e) => {
      if (!available(s) || !ready() || drag) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        if (!e.repeat) movePad(s);
        return;
      }
      const arrow = ['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp'].indexOf(e.key);
      const limit = ranges[plane],
        i = (plane === 'XYZ' ? 0 : 3) + (vertical ? 2 : Math.floor(arrow / 2));
      if (vertical && ['Home', 'End'].includes(e.key)) {
        e.preventDefault();
        draft[s][i] = e.key === 'Home' ? -limit : limit;
        redraw();
        return;
      }
      if (arrow < 0) return;
      e.preventDefault();
      const v = draft[s][i] + (arrow % 2 ? 1 : -1) * (e.shiftKey ? 1 : 0.1);
      draft[s][i] = Number(Math.max(-limit, Math.min(limit, v)).toFixed(1));
      redraw();
    };
  }

  function addBoard(s) {
    const section = document.createElement('section');
    const ticks = Array.from(
      { length: 11 },
      (_, i) => '<em class="railTick" aria-hidden="true" style="top:' + i * 10 + '%"></em>',
    ).join('');
    section.className = 'padArm';
    section.dataset.side = s;
    section.innerHTML =
      '<div class="line"><h3>' +
      cn[s] +
      '臂</h3><button class="light" data-zero>六轴清零</button></div>' +
      '<div class="padSpace"><div class="planeBoard" tabindex="0" role="group">' +
      '<i class="west"></i><i class="east"></i><i class="north"></i><i class="south"></i>' +
      '<svg viewBox="0 0 100 100" aria-hidden="true"><line x1="50" y1="50"/><circle cx="50" cy="50" r="1.5"/></svg><span class="dot"></span></div>' +
      '<div class="railBox"><i></i><div class="axisRail" role="slider" aria-orientation="vertical" tabindex="0">' +
      ticks +
      '<span></span></div><i></i></div></div>' +
      '<div class="padValues">' +
      ['X', 'Y', 'Z', 'Roll', 'Pitch', 'Yaw']
        .map((a) => '<span>' + a + '<b>0</b></span>')
        .join('') +
      '</div>' +
      '<div class="padActions"><button data-pad-grip="0">0 闭合</button><button data-pad-grip="1">1 张开</button>' +
      '<button class="applyPad">执行' +
      cn[s] +
      '臂</button></div>';
    $('padArms').append(section);
    const board = section.querySelector('.planeBoard'),
      rail = section.querySelector('.axisRail');
    const apply = section.querySelector('.applyPad');
    panels[s] = {
      board,
      rail,
      apply,
      axes: section.querySelectorAll('.padSpace i'),
      dot: board.querySelector('.dot'),
      line: board.querySelector('line'),
      values: section.querySelectorAll('.padValues span'),
    };
    section.querySelector('[data-zero]').onclick = () => {
      cancelDrag();
      draft[s] = zeros();
      redraw();
    };
    apply.onclick = () => movePad(s);
    for (const button of section.querySelectorAll('[data-pad-grip]')) {
      const value = button.dataset.padGrip;
      button.setAttribute(
        'aria-label',
        cn[s] + '臂 · ' + (value === '0' ? '闭合' : '张开') + '夹爪',
      );
      button.onclick = () => {
        if (!ready() || !available(s) || mode() !== 'pad') return;
        cancelDrag();
        // Reuse the 1D gripper path including its slider, with no pose attached.
        gripButtons(s)
          .find((b) => b.dataset.grip === (value === '1' ? '100' : '0'))
          .click();
      };
    }
    bindSurface(board, s, false);
    bindSurface(rail, s, true);
  }
  for (const b of $('planes').children)
    b.onclick = () => {
      cancelDrag();
      plane = b.dataset.plane;
      redraw();
    };
  for (const b of $('gain').children)
    b.onclick = () => {
      cancelDrag();
      ranges[plane] = +b.dataset.gain;
      redraw();
    };
  sides.forEach(addBoard);

  function preview(cmd) {
    const box = $('vectorPreview');
    box.replaceChildren();
    if (!cmd) return;
    for (const [side, v] of Object.entries(cmd.poses)) {
      const row = document.createElement('div');
      row.className = 'vectorRow';
      row.dataset.side = side;
      const tag = document.createElement('strong');
      tag.textContent = side === 'left' ? 'L' : 'R';
      row.append(tag);
      [...v, side in cmd.grips ? cmd.grips[side] / 100 : null].forEach((num, i) => {
        const item = document.createElement('span'),
          label = document.createElement('b');
        label.textContent = i === 6 ? 'G' : axes[i];
        const value = num == null ? '—' : Number(num.toFixed(3)).toString();
        item.append(label, value);
        item.title = num == null ? t('Hold grip', '保持开度') : label.textContent + ' ' + num;
        row.append(item);
      });
      box.append(row);
    }
  }

  function validate() {
    commands = [];
    problem = '';
    try {
      commands = parse();
    } catch (e) {
      problem = e.message;
    }
    const n = commands.length,
      first = commands[0];
    const summary = n
      ? (n === 1 ? t('1 action', '1 个动作') : t(n + ' actions · first', n + ' 个动作 · 首步')) +
        ' · ' +
        (first.absolute ? t('Absolute', '绝对位姿') : t('Relative', '相对变化'))
      : '';
    text(
      'vectorInfo',
      problem ||
        summary ||
        t('One action per line or paste a JSON array.', '每行一个动作，也可粘贴 JSON 数组。'),
    );
    $('vectorInfo').classList.toggle('invalid', !!problem);
    input.setAttribute('aria-invalid', String(!!problem));
    $('runVector').disabled = !n;
    text(
      'runVector',
      n > 1 ? t('Run chunk', '执行动作块') + ' · ' + n : t('Run vector', '执行向量'),
    );
    preview(first);
    selectButton($('vectorKind'), 'kind', defaults.kind);
    selectButton($('vectorArm'), 'arm', defaults.arm);
  }

  function setInput(value) {
    input.value = value;
    validate();
    input.focus();
  }
  for (const b of $('vectorArm').children)
    b.onclick = () => {
      if (!available(b.dataset.arm)) return;
      defaults.arm = b.dataset.arm;
      validate();
    };
  for (const b of $('vectorKind').children)
    b.onclick = () => {
      defaults.kind = b.dataset.kind;
      validate();
    };
  input.oninput = validate;
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!e.repeat) $('runVector').click();
    }
  };
  $('clearVector').onclick = () => setInput('');
  $('sampleChunk').onclick = () => {
    defaults.kind = 'rel';
    setInput(singleArm() ? 'L 0 0 0 0 0 0 1\nL 0 0 0 0 0 0 0' : dualPlaceholder);
  };
  $('fillPose').onclick = () => {
    const s = defaults.arm;
    if (!ready() || !available(s) || !sides.includes(s)) return;
    const row =
      (s === 'left' ? 'L' : 'R') +
      ' abs ' +
      current.arms[s].pose.map((v) => Number(v.toFixed(3))).join(' ');
    if (problem || commands.length >= WristCommands.maxRows) {
      warnOperator(problem || t('Chunk is full', '动作块已满'));
      return;
    }
    setInput([...commands.map(WristCommands.format), row].join('\n'));
  };
  setupGuide(
    () => !$('picker').open && ready() && !input.value.trim(),
    (example) => {
      showMode('vector');
      setInput(example);
    },
  );

  function transmit(cmd) {
    // A gripper-only row should leave the wrist alone, even near a singularity.
    const side = Object.keys(cmd.poses)[0];
    if (!cmd.absolute && side in cmd.grips && cmd.poses[side].every((v) => v === 0)) {
      return send('move', { grips: cmd.grips, frame: 'world' });
    }
    return send('move', cmd);
  }

  // Keep at most one move in flight. After its matching receipt, also wait
  // for the corresponding final camera frame, including same-step previews.
  function progress() {
    const n = block.list.length;
    text('blockStatus', t('Chunk ', '动作块 ') + (block.index + 1) + ' / ' + n);
    $('blockProgress').max = n;
    $('blockProgress').value = block.index + 1;
    preview(block.list[block.index]);
    text('vectorInfo', WristCommands.format(block.list[block.index]));
  }

  function finishBlock(message, ok = false) {
    if (!block) return;
    clearTimeout(block.timer);
    block = null;
    $('blockRun').hidden = true;
    $('vectorActions').hidden = false;
    if (message) logEvent(message, ok ? 'ok' : 'warn');
    validate();
  }

  function cancelBlock(pause = true) {
    if (!block) return;
    const needPause = pause && connected && (busy || current?.running);
    finishBlock(t('Chunk stopped', '动作块已停止'));
    if (needPause) send('pause');
    else lock();
  }

  function dispatch() {
    const b = block;
    if (!b) return;
    if (
      !connected ||
      b.episode !== episode ||
      fatal ||
      !current ||
      current.end ||
      busy ||
      waiting !== null
    ) {
      cancelBlock(false);
      return;
    }
    b.reply = null;
    progress();
    b.id = transmit(b.list[b.index]);
    if (!b.id) {
      cancelBlock(false);
      return;
    }
    b.timer = setTimeout(() => {
      if (block !== b) return;
      warnOperator(t('Timed out waiting for motion or images', '等待动作或画面超时'));
      cancelBlock();
    }, 45000);
  }

  function checkFrame() {
    const b = block,
      d = b?.reply;
    if (!d || !current || busy || waiting !== null || current.episode !== b.episode) return;
    if (current.step < d.step || current.seq < d.frameSeq) return;
    clearTimeout(b.timer);
    b.reply = null;
    if (current.end || ++b.index >= b.list.length) {
      finishBlock(
        current.end
          ? t('Episode ended', '回合结束')
          : t('Chunk complete', '动作块执行完成') + ' · ' + b.list.length,
        !current.end || current.end === 'success',
      );
      lock();
      return;
    }
    // Finish acknowledging the displayed frame before releasing another row.
    setTimeout(() => {
      if (block === b) dispatch();
    }, 0);
  }

  function onReply(d) {
    if (!block) return;
    if (
      d.id !== block.id ||
      d.episode !== block.episode ||
      d.type !== 'done' ||
      d.stopped ||
      d.missed ||
      d.end ||
      d.message !== '执行完成' ||
      !Number.isInteger(d.frameSeq)
    ) {
      finishBlock(
        d.end
          ? null
          : t('Chunk stopped at row ', '动作块停止于第 ') +
              (block.index + 1) +
              (locale === 'zh' ? ' 行' : ''),
      );
      return;
    }
    block.reply = d;
  }

  function run() {
    if (!ready()) return;
    validate();
    if (!commands.length) return;
    if (commands.length === 1) {
      transmit(commands[0]);
      return;
    }
    block = { list: commands, index: 0, episode };
    $('blockRun').hidden = false;
    $('vectorActions').hidden = true;
    dispatch();
  }
  $('runVector').onclick = run;
  $('stopBlock').onclick = () => cancelBlock();

  function interrupt() {
    cancelDrag();
    cancelBlock();
  }
  window.addEventListener('blur', interrupt);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) interrupt();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && (block || drag)) {
      e.preventDefault();
      interrupt();
    }
  });

  function reset() {
    cancelDrag();
    finishBlock();
    for (const s of sides) draft[s] = zeros();
    plane = 'XYZ';
    ranges.XYZ = ranges.RPY = 50;
    $('padSnap').checked = true;
    $('padQuick').checked = false;
    input.value = '';
    defaults.arm = 'left';
    defaults.kind = 'rel';
    localizeView();
  }

  function localizeView() {
    syncArms();
    validate();
    redraw();
    if (block) progress();
  }
  return {
    reset,
    localizeView,
    onReply,
    checkFrame,
    active: () => !!block,
    cancel: () => cancelBlock(),
    abort: () => {
      cancelDrag();
      finishBlock(t('Chunk interrupted', '动作块已中断'));
    },
  };
}

// Both the dialog and the copied Markdown use these instructions.
function wristGuide(single) {
  const t = labelFor,
    arm = single ? t('the arm', '机械臂') : t('the left arm', '左臂');
  return [
    {
      id: 'start',
      title: t('Getting started', '快速上手'),
      rows: [
        [
          t('Goal', '目标'),
          t(
            'Use this tab for the requested task. Keep the current episode unless asked to switch or reset. Examples are for reference only.',
            '在当前页面按用户目标操作。未要求切换或重置时，沿用当前回合。下方示例仅供参考。',
          ),
        ],
        [
          t('New task', '新任务'),
          t(
            'Select task → choose a task and layout → Practice or Benchmark → Start task.',
            '选择任务 → 选任务和布局 → 自由练习或标准评测 → 启动任务。',
          ),
        ],
        [
          t('Before moving', '先观察'),
          t(
            'Read Task details. In Single step, wait for Ready and check the live views. World axes are +X right, +Y forward, +Z up.',
            '先看「任务详情」和画面。单步模式等绿灯再操作。世界坐标 +X 右、+Y 前、+Z 上。',
          ),
        ],
      ],
    },
    {
      id: 'modes',
      title: t(
        'Wrist controls · move ' + arm + ' forward 10 mm · choose one',
        '末端控制示例 · 让' + arm + '前进 10 mm，三选一',
      ),
      rows: [
        [
          t('1D Keys', '1D 按键'),
          t(
            'Set Move to `10 mm`. Click `+Y Fwd` once or use its shortcut. Motion starts immediately.',
            '平移选 `10 mm`，点一次 `+Y 前` 或按角标快捷键，立即移动。',
          ),
        ],
        [
          t('2D Pad', '2D 坐标板'),
          t(
            'Turn off Run on release. Zero all → Move XYZ → ±50. Drag one cell up from center. Check `Y = +10`, then click Move left.',
            '取消勾选「松开即执行」。六轴清零 → 平移 XYZ → ±50。方板从中心向上拖一格，确认 `Y = +10`，点「执行左臂」。',
          ),
        ],
        [
          t('6D Vector', '6D 向量'),
          t(
            'For a single move, keep just one line in the input. Check the preview, then click Run vector or press `Ctrl + Enter`.',
            '单次动作只留一行。核对预览后点「执行向量」或按 `Ctrl + Enter`。',
          ),
          'L rel 0 10 0 0 0 0',
        ],
      ],
    },
    {
      id: 'syntax',
      title: t('6D input · one action per line', '6D 输入框 · 每行一个单臂动作'),
      rows: [
        [
          t('Prefix', '前缀'),
          (single
            ? t('`L` only. ', '单臂只用 `L`。')
            : t('`L` left, `R` right. ', '`L` 左臂，`R` 右臂。')) +
            t(
              '`rel` adds a change. `abs` sets a world pose. Omit either prefix to use its panel setting.',
              '`rel` 相对当前位姿，`abs` 指定世界位姿。省略前缀时用上方选项。',
            ),
        ],
        [
          t('Values', '数值'),
          t(
            '`X Y Z R P W [G]`. XYZ in mm, RPW in degrees about X/Y/Z. G is optional. 0 closes and 1 opens. Omit G to keep the setting.',
            '`X Y Z R P W [G]`。XYZ 用 mm，RPW 分别绕 X、Y、Z 转动（°）。末位 G 可选，0 闭合、1 张开，省略则保持开度。',
          ),
        ],
        [
          t('Sequence', '多行执行'),
          t(
            'Use spaces between values. Run chunk executes up to ' +
              WristCommands.maxRows +
              ' rows in order. Stop, `Esc` or a failed move cancels the rest.',
            '数字用空格分隔。「执行动作块」逐行执行，最多 ' +
              WristCommands.maxRows +
              ' 行。点「停止」、按 `Esc` 或执行失败会取消后续动作。',
          ),
        ],
      ],
    },
    {
      id: 'more',
      title: t('Controls and feedback', '控制与反馈'),
      rows: [
        [
          t('Pad', '坐标板'),
          t(
            'The square sets X/Y and the rail sets Z. Rotate RPY switches to Roll/Pitch and Yaw. Zero all clears both groups. Run on release moves as soon as you let go.',
            '方板调 X/Y，竖条调 Z。旋转 RPY 时分别调 Roll/Pitch 和 Yaw。六轴清零会清除两组增量。开启「松开即执行」后松手就动。',
          ),
        ],
        [
          t('Gripper', '夹爪'),
          t(
            'Open and Close act immediately. In 1D, Shift-click a direction to include the gripper setting. In 6D, `L rel 0 0 0 0 0 0 1` only opens the gripper.',
            '张开、闭合立即执行。1D 按住 Shift 点击方向键可同时调爪。6D 只张开夹爪用 `L rel 0 0 0 0 0 0 1`。',
          ),
        ],
        [
          t('Editor', '编辑'),
          t(
            'Current pose appends an absolute target. You can also paste a JSON array. Check every row before running, especially if the box already contains actions.',
            '「当前位姿」追加一行绝对目标。也可粘贴 JSON 数组。执行前核对所有行，避免重复执行旧指令。',
          ),
        ],
        [
          t('Views', '画面'),
          t(
            'Click a view to zoom. Click two points to measure. The 100 mm grid applies only to the selected plane. Drag dividers to resize.',
            '点击画面放大，选两点测距。100 mm 网格只适用于所选平面。拖动分隔线调整布局。',
          ),
        ],
        [
          t('Check', '核对'),
          t(
            'Wait for the new frame after each move. Check the pose and Activity before continuing. ε gives position and rotation errors. Expand `!` for details. Stop on success or episode end.',
            '每步等画面更新，核对位姿和日志再继续。ε 表示位置和角度误差。遇到 `!` 先展开查原因。成功或回合结束即停止。',
          ),
        ],
        [
          t('Simulation', '推进与复位'),
          t(
            'Advance runs one simulation step. Continuous runs until paused. Home returns one arm. Reset restarts the task.',
            '「推进」让仿真走一步，连续模式会自动推进。「复位」让该臂回到起点，「重置」重新开始任务。',
          ),
        ],
      ],
    },
  ];
}

function guideMarkdown(title, sections) {
  return (
    '# ' +
    title +
    '\n\n' +
    sections
      .map(
        ({ title, rows }) =>
          '## ' +
          title +
          '\n\n' +
          rows
            .map(
              ([label, body, example]) =>
                '- **' +
                label +
                '** ' +
                body +
                (example ? '\n\n  ```text\n  ' + example + '\n  ```' : ''),
            )
            .join('\n'),
      )
      .join('\n\n') +
    '\n'
  );
}

// Each opening uses the active language and robot, including the first-run picker.
function setupGuide(canFill, fill) {
  const dialog = $('guide'),
    body = $('guideBody'),
    copy = $('guideCopy'),
    manual = $('guideManual');
  const t = labelFor;
  let markdown = '',
    feedback;

  function renderRow([label, content, example]) {
    const row = document.createElement('div'),
      term = document.createElement('dt'),
      description = document.createElement('dd');
    term.textContent = label;
    content.split('`').forEach((piece, i) => {
      if (i % 2) {
        const code = document.createElement('code');
        code.textContent = piece;
        description.append(code);
      } else description.append(piece);
    });
    if (example) {
      const sample = document.createElement('div'),
        code = document.createElement('code');
      sample.className = 'guideSample';
      code.textContent = example;
      sample.append(code);
      if (canFill()) {
        const button = document.createElement('button');
        button.textContent = t('Fill 6D input', '填入 6D 输入框');
        button.title = t('Preview only', '仅预填，不执行');
        button.onclick = () => {
          if (!canFill()) {
            button.disabled = true;
            return;
          }
          dialog.close();
          fill(example);
        };
        sample.append(button);
      }
      description.append(sample);
    }
    row.append(term, description);
    return row;
  }

  function open(syntaxOnly) {
    const sections = wristGuide($('picker').open ? singleArm(platformKey) : singleArm());
    const title = t('RUAWeb guide', 'RUAWeb 操作说明');
    markdown = guideMarkdown(title, sections);
    text('guideTitle', syntaxOnly ? t('6D input syntax', '6D 输入格式') : title);
    text('guideCopyText', t('Copy guide', '复制指南'));
    copy.title = t('Copy the full guide as Markdown', '复制完整 Markdown 指南');
    clearTimeout(feedback);
    manual.hidden = true;
    manual.value = '';
    body.replaceChildren();
    for (const { id, title, rows } of sections) {
      if (syntaxOnly && id === 'start') continue;
      const more = id === 'more',
        exampleOnly = syntaxOnly && id === 'modes';
      const group = document.createElement(more ? 'details' : 'section');
      const heading = document.createElement(more ? 'summary' : 'h3'),
        list = document.createElement('dl');
      heading.textContent = exampleOnly ? t('Example · forward 10 mm', '示例 · 前进 10 mm') : title;
      const items = exampleOnly ? rows.filter((row) => row[2]) : rows;
      list.append(...items.map(renderRow));
      group.append(heading, list);
      body.append(group);
    }
    dialog.showModal();
    body.scrollTop = 0;
  }
  copy.onclick = async () => {
    const value = markdown;
    let ok = false;
    try {
      await navigator.clipboard.writeText(value);
      ok = true;
    } catch {
      // Non-secure deployments can still use the browser's native copy command.
      manual.hidden = false;
      manual.value = value;
      manual.focus();
      manual.select();
      try {
        ok = document.execCommand('copy');
      } catch {}
    }
    if (ok && !manual.hidden) {
      manual.hidden = true;
      copy.focus();
    }
    clearTimeout(feedback);
    text('guideCopyText', ok ? t('Copied', '已复制') : t('Press Ctrl+C', '请按 Ctrl+C'));
    if (ok) feedback = setTimeout(() => text('guideCopyText', t('Copy guide', '复制指南')), 1800);
  };
  $('help').onclick = $('pickerHelp').onclick = () => open(false);
  $('vectorHelp').onclick = () => open(true);
}
