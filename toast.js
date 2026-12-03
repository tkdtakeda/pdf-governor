// ============================================================
// TOAST — 画面下部に短時間表示する通知（任意でアクションボタン付き）
//
// 例: Toast.show('ページを削除しました', {
//       icon: 'fa-trash-can',
//       action: { label: '元に戻す', icon: 'fa-rotate-left', onClick: fn },
//     });
//
// 同時に表示するのは 1 件のみ。新しい通知は前の通知を置き換える
// （連続操作時に通知が積み重なって画面を覆わないようにするため）。
// ============================================================
const Toast = (() => {
  const DEFAULT_DURATION = 5000;
  let _el    = null;
  let _timer = null;

  function ensureEl() {
    if (_el) return _el;
    _el = document.createElement('div');
    _el.id = 'toast';
    _el.setAttribute('role', 'status');
    _el.setAttribute('aria-live', 'polite');
    document.body.appendChild(_el);
    return _el;
  }

  function hide() {
    clearTimeout(_timer);
    _timer = null;
    _el?.classList.remove('show');
  }

  function show(message, { icon = 'fa-circle-info', action = null, duration = DEFAULT_DURATION } = {}) {
    const el = ensureEl();
    clearTimeout(_timer);

    el.innerHTML = '';
    const ic = document.createElement('i');
    ic.className = `fa-solid ${icon} toast-icon`;
    const msg = document.createElement('span');
    msg.className = 'toast-msg';
    msg.textContent = message;
    el.append(ic, msg);

    if (action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.innerHTML = `<i class="fa-solid ${action.icon || 'fa-rotate-left'}"></i>`;
      btn.append(document.createTextNode(action.label));
      btn.addEventListener('click', () => { hide(); action.onClick(); });
      el.appendChild(btn);
    }

    // 再表示時もアニメーションが走るようにクラスを付け直す
    el.classList.remove('show');
    void el.offsetWidth;
    el.classList.add('show');

    el.onmouseenter = () => clearTimeout(_timer);
    el.onmouseleave = () => { _timer = setTimeout(hide, duration); };
    _timer = setTimeout(hide, duration);
  }

  return { show, hide };
})();
