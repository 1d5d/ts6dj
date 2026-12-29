# vendor/node-pre-gyp.tgz

Пропатченная версия `@discordjs/node-pre-gyp@0.4.5` (лицензия BSD-3-Clause,
исходники из npm-пакета). Единственное изменение — `lib/install.js` переведён
с удалённого в node-tar 8 API (`tar.extract({ cwd, strip, onentry })` +
`.pipe()` → `tar.extract({ input, cwd, strip, onEntry })` с `await`).

Зачем: `@discordjs/node-pre-gyp` зависит от `tar@^6`, а `tar <= 8.0.1` содержит
критическую/высокую уязвимость (GHSA). В `package.json` задан override
`"tar": "^8.2.3"`, но старый код распаковки с `tar@8` не работает и установка
`@discordjs/opus` падает. Override `"@discordjs/node-pre-gyp": "file:./vendor/node-pre-gyp.tgz"`
заменяет пакет на патченный tarball; `npm audit` при этом чист.

Обновление: при выходе нового `@discordjs/node-pre-gyp` или `tar` проверить,
что апстрим уже совместим с новым `tar`; если нет — повторить патч
`lib/install.js` и пересобрать tarball:

```bash
npm pack @discordjs/node-pre-gyp@0.4.5
# распаковать, применить правку в lib/install.js, затем:
tar --transform 's,^package,node-pre-gyp,' -czf vendor/node-pre-gyp.tgz node-pre-gyp
```
