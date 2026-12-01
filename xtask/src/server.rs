//! Before a release, checks that the official server already has its interface
//! (docs/development.md#接口兼容).

use std::process::Command;

/// What the server builds with from this repository, as far as it shapes what the server does.
const SERVED: [&str; 4] = [
    "crates/cloud-api",
    "crates/transport",
    "crates/net",
    "crates/failure",
];

/// Fails unless the official server was built from a commit with the same `SERVED` crates as
/// `release`, a commit or tag, or from one after it.
pub async fn check(release: &str) -> crate::Result {
    let net = net::Net::new(Vec::new()).map_err(|e| format!("准备网络连接失败：{e}"))?;
    let url = format!("{}{}", account::OFFICIAL_ADDRESS, cloud_api::path::HEALTH);
    let response = net.http().get(&url).send().await?.error_for_status()?;
    let health: cloud_api::Health = serde_json::from_slice(&response.bytes().await?)?;
    let deployed = health.public.ok_or(
        "服务端没有写明构建它的公开仓库提交，请用服务端仓库的 cargo xtask deploy 重新部署",
    )?;
    let git = |args: &[&str]| {
        Command::new("git")
            .args(args)
            .current_dir(crate::root())
            .status()
    };
    if !git(&["cat-file", "-e", &format!("{deployed}^{{commit}}")])?.success() {
        return Err(format!("本地没有服务端部署的提交 {deployed}，请先 git fetch").into());
    }
    let same = git(&[&["diff", "--quiet", &deployed, release, "--"][..], &SERVED].concat())?;
    let after = git(&["merge-base", "--is-ancestor", release, &deployed])?;
    if !same.success() && !after.success() {
        return Err(
            format!("服务端部署的是 {deployed}，还没有这一版的接口：先部署服务端，再发布").into(),
        );
    }
    println!("服务端部署的 {deployed} 已有这一版的接口");
    Ok(())
}
