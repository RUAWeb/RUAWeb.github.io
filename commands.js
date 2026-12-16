'use strict';

// Input is data only. Validate all rows before the first command can be sent.
const WristCommands = (() => {
  const maxRows = 256;
  const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
  const arms = ['left', 'right'];
  const types = ['rel', 'abs'];

  function parse(source, defaults = {}, zh = false) {
    const t = (en, cn) => (zh ? cn : en);
    let line = 0;

    function check(ok, en, cn) {
      if (!ok)
        throw new Error(
          (line ? t('Row ' + line + ' · ', '第 ' + line + ' 行 · ') : '') + t(en, cn),
        );
    }

    let arm = defaults.arm ?? 'left',
      kind = defaults.kind ?? 'rel';
    const result = [];

    function add(row, target = arm, mode = kind) {
      check(result.length < maxRows, 'Up to 256 actions per block', '每个动作块最多 256 步');
      check(arms.includes(target) && types.includes(mode), 'Invalid arm or mode', '手臂或模式无效');
      check(
        Array.isArray(row) && (row.length === 6 || row.length === 7),
        'Use 6 or 7 numbers per arm',
        '每臂需 6 或 7 个数值',
      );
      check(
        row.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e8),
        'Invalid number',
        '数值无效',
      );
      const values = row.slice(0, 6).map((x) => (x === 0 ? 0 : x));
      check(Math.hypot(...values.slice(0, 3)) < 4000, 'Position exceeds workspace', '超出工作空间');
      check(
        values.slice(3).every((x) => Math.abs(x) <= 360),
        'Angles must be within ±360°',
        '角度范围为 ±360°',
      );
      const grips = {};
      if (row.length === 7) {
        check(
          row[6] === 0 || row[6] === 1,
          'Grip must be 0 (close) or 1 (open)',
          '夹爪只接受 0（闭合）或 1（张开）',
        );
        grips[target] = row[6] === 1 ? 100 : 0;
      }
      result.push({
        mode: 'single',
        frame: 'world',
        absolute: mode === 'abs',
        poses: { [target]: values },
        grips,
      });
    }

    const input = source.trim().replace(/^chunk(?=\s|:|\[|\{|$)\s*:?\s*/i, '');
    if (!source.trim()) return [];

    if (/^[\[{]/.test(input)) {
      let value;
      try {
        value = JSON.parse(input);
      } catch {
        throw new Error(t('Invalid JSON array', 'JSON 数组格式无效'));
      }
      if (value && !Array.isArray(value) && typeof value === 'object') {
        check(
          Object.keys(value).every((k) => ['actions', 'chunk', 'arm', 'mode'].includes(k)) &&
            Object.hasOwn(value, 'actions') !== Object.hasOwn(value, 'chunk'),
          'Use actions or chunk, plus optional arm and mode',
          '使用 actions 或 chunk，可指定 arm 和 mode',
        );
        if (Object.hasOwn(value, 'arm')) arm = value.arm;
        if (Object.hasOwn(value, 'mode')) kind = value.mode;
        value = value.actions ?? value.chunk;
      }
      check(
        Array.isArray(value) && value.length,
        'Empty or invalid action block',
        '动作块为空或格式无效',
      );
      if (!Array.isArray(value[0])) value = [value];
      value.forEach((v, i) => {
        line = i + 1;
        add(v);
      });
    } else {
      input.split(/[\r]?\n|[;；]/).forEach((raw, i) => {
        line = i + 1;
        const s = raw.trim().replaceAll('，', ',').replaceAll('−', '-');
        if (!s) return;
        check(!/(^,|,$|,\s*,)/.test(s), 'Missing number', '缺少数值');
        // In the compact L-… form the first dash separates fields. A second dash is a sign.
        let tokens;
        if (/^[lr]-/i.test(s)) {
          const fields = s.slice(1).match(/-[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/gi) || [];
          check(fields.join('') === s.slice(1), 'Invalid compact row', '短横线格式无效');
          tokens = [s[0].toLowerCase(), ...fields.map((v) => v.slice(1))];
        } else tokens = s.toLowerCase().split(/[\s,]+/);
        let side, type;
        while (tokens.length) {
          const token = tokens[0];
          if ((token === 'l' || token === 'r') && !side)
            side = tokens.shift() === 'l' ? 'left' : 'right';
          else if (arms.includes(token) && !side) side = tokens.shift();
          else if (types.includes(token) && !type) type = tokens.shift();
          else break;
        }
        check(
          tokens.every((v) => number.test(v)),
          'Expected XYZRPW and optional grip',
          '请输入 XYZRPW 和可选的夹爪开度',
        );
        add(tokens.map(Number), side, type);
      });
      check(result.length, 'Empty action block', '动作块为空');
    }
    return result;
  }

  // Preserve the selected arm and mode when appending a measured pose.
  function format(cmd) {
    const s = Object.keys(cmd.poses)[0];
    const grip = s in cmd.grips ? [cmd.grips[s] / 100] : [];
    return [s === 'left' ? 'L' : 'R', cmd.absolute ? 'abs' : 'rel', ...cmd.poses[s], ...grip].join(
      ' ',
    );
  }
  return { parse, format, maxRows };
})();

if (typeof module !== 'undefined') module.exports = WristCommands;
