# 给 Agent 的插件安装教程

对象：`yangyuan-hu/dingtalk-multi-bot`（包名 `@local/dsh-dingtalk-multi`）。
适用场景：把本地检出的插件以 `link:` 方式注册进 DSH profile，使侧边栏「钉钉机器人」加载并运行。

## 0. 固定变量

```bash
set -e
PLUGIN_DIR="E:/python/钉钉多机器人"
PROFILE_DIR="${DSH_PROFILE_DIR:-$HOME/.dsh/profiles/desktop}"
PKG="@local/dsh-dingtalk-multi"
```

硬约束：

- 不要编辑 `cordis.yml`，它是空根层，由 bundle patch 组合生成。
- 只编辑 `$PROFILE_DIR/package.json` 与插件自身的 `cordis.patch.yml`。
- 机器人 AppSecret 保存于 DSH 凭证库 `dingtalk-multi/<robot id>`，不要写进 `package.json` 或 `cordis.patch.yml`。
- 不要把机器人运行时工作区（例如 `TK店铺助手/`、`销售助手/`）提交进 Git。

## 1. 探测环境

```bash
echo "DSH_HOME=${DSH_HOME:-$HOME/.dsh}"
echo "DSH_PROFILE_DIR=${DSH_PROFILE_DIR:-$HOME/.dsh/profiles/desktop}"
[ -f "$PLUGIN_DIR/package.json" ] || { echo "missing plugin package.json"; exit 1; }
[ -f "$PLUGIN_DIR/cordis.patch.yml" ] || { echo "missing cordis.patch.yml"; exit 1; }
[ -f "$PROFILE_DIR/package.json" ] || { echo "missing profile package.json"; exit 1; }
gh auth status
```

首次检出（若插件目录尚不存在）：

```bash
gh repo clone yangyuan-hu/dingtalk-multi-bot "$PLUGIN_DIR"
```

## 2. 校验 engines.dsh

插件 `package.json` 中 `engines.dsh` 必须覆盖当前 DSH 版本，否则插件管理器会拒绝加载并提示 `与 DSH x.y.z 不兼容`。

当前仓库已设为：

```json
"engines": { "dsh": "^0.2.2-rc.3" }
```

该范围对 `0.2.2-rc.5`、`0.2.2`、`0.2.3-alpha.4` 均成立。若 DSH 版本更高且报不兼容，才调整 `engines.dsh`，改完继续第 3 步。

## 3. 幂等注册到 profile

```bash
node - "$PROFILE_DIR/package.json" "$PKG" "$PLUGIN_DIR" <<'NODE'
const fs = require('node:fs')
const [file, pkg, dir] = process.argv.slice(2)
const data = JSON.parse(fs.readFileSync(file, 'utf8'))
data.dependencies ||= {}
data.dependencies[pkg] = 'link:' + dir.replace(/\\/g, '/')
data.dsh ||= {}
data.dsh.profile ||= {}
const bundles = data.dsh.profile.bundles ||= []
if (!bundles.includes(pkg)) bundles.push(pkg)
data.dsh.profile.patchReload = 'live'
fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
console.log('registered', pkg, '->', data.dependencies[pkg])
NODE
```

期望结果：`package.json` 的 `dependencies` 含 `"@local/dsh-dingtalk-multi": "link:E:/python/钉钉多机器人"`，`dsh.profile.bundles` 含 `"@local/dsh-dingtalk-multi"`。

`cordis.patch.yml` 应包含：

```yaml
- insert:
    - id: dingtalk-multi
      name: '@local/dsh-dingtalk-multi'
      config:
        robots: []
```

## 4. 安装链接

```bash
cd "$PROFILE_DIR"
pnpm install --ignore-scripts
```

`--ignore-scripts` 避免触发 profile 中无关原生依赖重建；本插件没有安装脚本。

## 5. 验证

```bash
ls -la "$PROFILE_DIR/node_modules/@local/dsh-dingtalk-multi"
node -e "console.log(require.resolve('$PKG', { paths: ['$PROFILE_DIR'] }))"
node -e "const p=require('$PROFILE_DIR/package.json'); console.log('dep:', p.dependencies['$PKG']); console.log('bundle:', p.dsh.profile.bundles.includes('$PKG'))"
node --check "$PLUGIN_DIR/index.js"
node --check "$PLUGIN_DIR/client.js"
```

通过标准：

- 符号链接指向 `$PLUGIN_DIR`。
- `require.resolve` 输出 `$PLUGIN_DIR/index.js`。
- `dep` 与 `bundle` 均为真。
- 两个 JS 文件语法检查通过。

## 6. 重载与验收

1. 在 DSH 插件管理器重载 `dingtalk-multi`；若侧边栏未出现，重启 DSH。
2. 打开侧边栏「钉钉机器人」，点击「＋ 添加机器人」。
3. 填写名称、AppKey、AppSecret，选择工作区与会话（或自动创建），填写人设并保存。
4. 在钉钉 @ 机器人发送一条文本、一张图片、一个文件；确认文本回复与真实附件均送达，且没有空白图片占位。

日志检查：

```bash
grep -i 'dingtalk-multi' "${DSH_HOME:-$HOME/.dsh}/logs/desktop-next.log" | tail -30
```

不应出现 `incompatible`、`Cannot find package`、`Specified api is not found`、`session event at seq ... message must have role "user"`、`pi-ai cannot represent an image`。

外部直接请求 Web GUI 端口可能返回 `403 Browser access is disabled`，该响应与插件加载无关；在 DSH 内部插件页验收。

## 7. 故障表

| 现象 | 判定 | 处理 |
| --- | --- | --- |
| `@local/dsh-dingtalk-multi@0.1.0 与 DSH ... 不兼容` | `engines.dsh` 未覆盖当前版本 | 将 `engines.dsh` 改为 `^0.2.2-rc.3`，重载插件 |
| 找不到模块 / 侧边栏无入口 | 未注册 bundle 或符号链接缺失 | 重跑第 3、4 步，确认 `dsh.profile.bundles` 与 `node_modules/@local` 链接 |
| patch 未生效 | `package.json` 的 `dsh.profile.bundles` 少了包名，或 `cordis.patch.yml` 缺 `insert` | 补齐后重启 DSH |
| `stored session ... is corrupt: ... must have role "user"` | 旧版插件写入了无 `role` 的 `user/message` 事件 | 使用当前源码（`agent.followup` 与 `agent/inbox/spliced` 均带 `role: 'user'`），并修补损坏会话事件中缺失的 `role` |
| `pi-ai cannot represent an image in an in-history undefined message` | 历史图片消息角色缺失 | 修补会话中 `user/message` 的 `role: 'user'`，重载插件 |
| `钉钉上传附件失败 (404): Specified api is not found` | 使用了不存在的 `/v1.0/robot/messageFiles/upload` | 使用当前源码：`oapi.dingtalk.com/media/upload?access_token=...&type=image|file` |
| 图片发出来了但上方还有空白占位 | 文本回复里的 `![...](C:/本地路径)` 被钉钉 markdown 渲染为空图 | 使用当前源码的 `stripLocalMarkdown()`，文本移除本地路径图片标记，图片走独立文件消息 |

## 8. 卸载

```bash
node - "$PROFILE_DIR/package.json" "$PKG" <<'NODE'
const fs = require('node:fs')
const [file, pkg] = process.argv.slice(2)
const data = JSON.parse(fs.readFileSync(file, 'utf8'))
if (data.dependencies) delete data.dependencies[pkg]
if (data.dsh?.profile?.bundles) {
  data.dsh.profile.bundles = data.dsh.profile.bundles.filter(item => item !== pkg)
}
fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
console.log('unregistered', pkg)
NODE
cd "$PROFILE_DIR" && pnpm install --ignore-scripts
```

重载或重启 DSH 后插件移除；机器人配置与凭证不会自动删除。
