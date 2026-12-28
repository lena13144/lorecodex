# LoreCodex 酒馆助手卡内置说明

角色卡作者可以在酒馆助手脚本内容中内置稳定加载器：

```js
await import('https://cdn.jsdelivr.net/gh/lena13144/lorecodex@main/examples/lorecodex-tavern-helper-loader.js');
```

加载器会从 LoreCodex 的 GitHub Release 下载当前版本主脚本，并把它交给酒馆主页面执行。卡作者只需内置这一行，后续版本更新不需要重新制作角色卡。

## 固定版本

如果角色卡需要长期固定行为，可以直接把加载器中的 Release 地址固定到指定版本，或在卡脚本里使用固定版本加载器。跟随 `main` 会自动获得后续版本，固定版本则更容易复现和排查问题。

## 注意事项

- 用户需要能访问 GitHub Release，离线环境无法使用远程加载器。
- 不要同时启用原版 LoreCodex 扩展和卡内置版，否则会重复检索和注入。
- 远程脚本拥有酒馆助手脚本的权限，应只使用可信仓库地址。

完整的手动导入包仍可从 [GitHub Releases](https://github.com/lena13144/lorecodex/releases) 下载。
