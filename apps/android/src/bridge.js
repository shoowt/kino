/* Liga as páginas do KINO ao motor, no lugar da ponte do Electron. */
(() => {
  const chrome = Number(/Chrome\/(\d+)/.exec(navigator.userAgent)?.[1] ?? 999);
  if (chrome < 111) {
    // Aparelhos de TV costumam ter o navegador interno mais antigo: usam as cores já calculadas.
    addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('antigo'));
    new MutationObserver((_, observer) => {
      const styles = document.querySelectorAll('link[rel=stylesheet]:not([data-antigo])');
      for (const style of styles) {
        style.dataset.antigo = '';
        style.href = style.getAttribute('href').replace('.css', '-antigo.css');
      }
      if (document.body) observer.disconnect();
    }).observe(document.documentElement, { childList: true, subtree: true });
  }
  if (chrome < 92) {
    addEventListener('DOMContentLoaded', () => {
      document.body.style.cssText = 'display:block;padding:32px;background:#0d2a33;color:#fff;font:20px sans-serif';
      document.body.textContent = 'Este aparelho está com o navegador interno antigo. Na Play Store, atualize o "Android System WebView" e o Chrome, e abra o KINO de novo.';
    });
    throw new Error('WebView antigo');
  }
  const listeners = [];
  const emit = (name, data) => {
    for (const listener of listeners) listener(name, data);
  };
  window.kino = {
    async call(method, args) {
      try {
        const response = await fetch('call', { method: 'POST', body: JSON.stringify({ method, args }) });
        const result = await response.json();
        if (typeof result.bytes === 'string') return { value: Uint8Array.from(atob(result.bytes), (c) => c.charCodeAt(0)) };
        return result;
      } catch {
        return { error: 'O KINO parou de responder. Feche e abra de novo.' };
      }
    },
    on: (listener) => void listeners.push(listener),
  };
  const events = new EventSource(`events?view=${location.pathname.endsWith('controls.html') ? 'controls' : 'main'}`);
  let opened = false;
  events.onopen = async () => {
    // Depois de uma queda, o que mudou nesse meio-tempo vem no estado atual.
    if (opened) {
      const { value } = await window.kino.call('world', []);
      if (value) emit('world', value);
    }
    opened = true;
  };
  events.onmessage = ({ data }) => {
    const { name, data: content } = JSON.parse(data);
    emit(name, content);
  };
  /** Chamado pelo botão de voltar do Android: diz se havia algo a desfazer. */
  window.kinoBack = () => !dispatchEvent(new CustomEvent('kino-back', { cancelable: true }));
})();
