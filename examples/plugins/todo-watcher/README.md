# todo-watcher

这是一个零依赖的 `component-manifest-v0` `pipe` 示例。它从 stdin 读取一行请求，
只读扫描 `business_dir`，并把 `TODO` 和 `FIXME` 位置作为 `packets` 返回。

五分钟写一个自己的外挂可以按下面的步骤完成。

1. 复制本目录，给清单换一个唯一的 `id`。
2. 保持 `kind` 为 `pipe`，并声明 `side_effect: "none"`。
3. 让入口程序只读取 stdin 的 JSON，并在 stdout 输出一行 `{ packets, proposals, provenance, cost_ms }`。
4. 把诊断信息写到 stderr，避免污染协议 stdout。
5. 将清单放进 `$APERTURE_HOME/plugins/` 或伴生库的 `plugins/`，然后运行 `aperture plugin list` 和 `aperture plugin test <id>`。

入口程序不会获得隐藏凭据，也不应写入业务目录或伴生库。
