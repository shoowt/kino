import type { AddonView } from '../api.js';
import { call, esc } from './lib.js';
import { actions, attempt, forms, go, place, say, screens, tint, view } from './shell.js';

let list: AddonView[] = [];

function row(addon: AddonView): string {
  const provides = addon.provides.length > 0 ? `Oferece ${new Intl.ListFormat('pt-BR').format(addon.provides)}. ` : '';
  return `<li>${addon.logo ? `<img src="${esc(addon.logo)}" alt="">` : `<i>${esc([...addon.name][0] ?? '')}</i>`}
    <div><b>${esc(addon.name)}</b><span>${esc(provides + addon.description)}</span></div>
    ${addon.fixed ? '<span>Já vem no KINO</span>' : `<button class="quiet" data-do="remove-addon" data-arg="${esc(addon.url)}">Remover</button>`}</li>`;
}

function paint(): void {
  const element = document.getElementById('addon-list');
  if (element) element.innerHTML = list.map(row).join('');
}

export async function loadAddons(): Promise<void> {
  list = await call('addons');
  if (place.screen === 'addons') paint();
}

screens.addons = {
  render() {
    void tint(null);
    view.innerHTML = `<section class="page"><h1>Addons</h1><p>É dos addons que vêm os catálogos, as fontes e as legendas. Os do Stremio funcionam aqui.</p>
      <form class="field" data-form="addon"><label class="sr" for="addon-url">Endereço do addon</label><input id="addon-url" name="url" autocomplete="off" spellcheck="false" required placeholder="Cole o link do addon (https:// ou stremio://)"><button class="main">Instalar</button></form>
      <ul class="lines" id="addon-list" style="margin-top:20px"></ul></section>`;
    paint();
    void loadAddons();
  },
};

actions.addons = () => go('addons');
actions['remove-addon'] = (url) =>
  attempt(async () => {
    const name = list.find((a) => a.url === url)?.name ?? 'Addon';
    await call('removeAddon', url);
    say(`${name} removido`);
  });
forms.addon = async (form) => {
  const button = form.querySelector('button')!;
  button.disabled = true;
  button.textContent = 'Instalando';
  await attempt(async () => {
    say(`${await call('installAddon', String(new FormData(form).get('url')))} instalado`);
    form.reset();
  });
  button.disabled = false;
  button.textContent = 'Instalar';
};
