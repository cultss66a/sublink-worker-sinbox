#!/usr/bin/env bash
set -euo pipefail

# 一键部署脚本（Armbian/Debian/Ubuntu）
# 功能：
# - 支持自定义安装目录（默认 /mnt/disk/sublink-worker-main）
# - 自动检查 /mnt/disk 的挂载与 noexec 选项并给出提醒
# - 安装/校验 Node.js（NodeSource，默认安装 20.x）
# - 安装依赖并创建 systemd 服务，自动启动
# - 可指定服务名、端口、运行用户、Git 仓库与分支

INSTALL_DIR="/mnt/disk/sublink-worker-main"
PORT="8787"
SERVICE_NAME="sublink-worker"
BRANCH="main"
REPO_URL=""
RUN_USER="${SUDO_USER:-$(whoami)}"
SKIP_NODE="0"

usage() {
  cat <<EOF
用法: sudo bash $0 [选项]
  -r, --repo <url>         必填，Git 仓库地址（例如：https://github.com/xxx/sublink-worker-main.git）
  -d, --dir <path>         安装目录，默认 /mnt/disk/sublink-worker-main
  -p, --port <port>        监听端口，默认 8787
  -u, --user <user>        运行用户，默认当前用户(${RUN_USER})
  -b, --branch <branch>    Git 分支，默认 main
  --service-name <name>    systemd 服务名，默认 sublink-worker
  --no-node                跳过 Node.js 安装（系统已装且版本合适时可用）
  -h, --help               显示帮助
示例:
  sudo bash $0 -r "https://github.com/your/repo.git" -d /mnt/disk/sublink-worker-main -p 8787 -u youruser
EOF
}

# 解析参数
while [[ $# -gt 0 ]]; do
  case "$1" in
    -r|--repo) REPO_URL="$2"; shift 2;;
    -d|--dir) INSTALL_DIR="$2"; shift 2;;
    -p|--port) PORT="$2"; shift 2;;
    -u|--user) RUN_USER="$2"; shift 2;;
    -b|--branch) BRANCH="$2"; shift 2;;
    --service-name) SERVICE_NAME="$2"; shift 2;;
    --no-node) SKIP_NODE="1"; shift 1;;
    -h|--help) usage; exit 0;;
    *) echo "未知参数: $1"; usage; exit 1;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "请使用 sudo 或 root 运行"; exit 1
fi

if [[ -z "${REPO_URL}" && ! -d "${INSTALL_DIR}" ]]; then
  echo "错误: 未指定 --repo 且 ${INSTALL_DIR} 不存在，无法从仓库克隆。"
  echo "请使用 -r/--repo 提供 Git 仓库地址。"
  exit 1
fi

echo "[1/6] 安装系统依赖..."
apt-get update -y
apt-get install -y ca-certificates curl gnupg git

if [[ "${SKIP_NODE}" != "1" ]]; then
  if ! command -v node >/dev/null 2>&1; then
    echo "未检测到 Node.js，安装 Node.js 20 LTS（NodeSource）..."
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  fi
  if command -v node >/dev/null 2>&1; then
    NODE_MAJOR=$(node -v | sed 's/^v//' | cut -d. -f1)
    if [[ "${NODE_MAJOR}" -lt 18 ]]; then
      echo "检测到 Node.js 版本 < 18，升级至 20 LTS..."
      curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
      apt-get install -y nodejs
    fi
    echo "Node.js: $(node -v), npm: $(npm -v)"
  else
    echo "安装 Node.js 失败，请手动检查网络或重试。"; exit 1
  fi
else
  echo "跳过 Node.js 安装 (--no-node)."
fi

echo "[2/6] 目录与挂载检查..."
mkdir -p "$(dirname "${INSTALL_DIR}")"
# 如果安装在 /mnt/disk 下，做挂载与 noexec 检查
if [[ "${INSTALL_DIR}" == /mnt/disk* ]]; then
  if ! command -v findmnt >/dev/null 2>&1; then
    apt-get install -y util-linux
  fi

  if ! findmnt /mnt/disk >/dev/null 2>&1; then
    echo "警告: /mnt/disk 当前未挂载。"
    echo " - 如果这是独立磁盘/分区，请先完成挂载，并在 /etc/fstab 中添加自动挂载，以防重启后服务启动失败。"
  else
    MNT_OPTS=$(findmnt -no OPTIONS /mnt/disk || true)
    if echo "${MNT_OPTS}" | grep -qw noexec; then
      echo "警告: /mnt/disk 以 noexec 方式挂载，这可能导致 npm 脚本执行失败。"
      echo "请以 exec 方式重新挂载（示例：在 /etc/fstab 加 'exec'），然后重启或重新挂载该分区。"
    fi
    # fstab 检查
    if ! grep -E '^[^#].*\s/mnt/disk\s' /etc/fstab >/dev/null 2>&1; then
      SRC=$(findmnt -no SOURCE /mnt/disk || true)
      FSTYPE=$(findmnt -no FSTYPE /mnt/disk || true)
      echo "提示: /etc/fstab 未发现 /mnt/disk 的自动挂载条目。"
      echo "建议添加如下条目（请根据实际分区与需求调整）："
      echo "  ${SRC:-<设备或UUID>}  /mnt/disk  ${FSTYPE:-ext4}  defaults,noatime,nodiratime,exec  0  2"
      echo "添加后可执行: sudo mount -a 验证。"
    fi
  fi
fi

echo "[3/6] 部署项目到 ${INSTALL_DIR} ..."
if [[ ! -d "${INSTALL_DIR}" ]]; then
  git clone --depth=1 -b "${BRANCH}" "${REPO_URL}" "${INSTALL_DIR}"
else
  echo "目录已存在: ${INSTALL_DIR}"
  if [[ -d "${INSTALL_DIR}/.git" ]]; then
    echo "尝试更新仓库..."
    git -C "${INSTALL_DIR}" fetch --depth=1 origin "${BRANCH}" || true
    git -C "${INSTALL_DIR}" checkout "${BRANCH}" || true
    git -C "${INSTALL_DIR}" pull --ff-only || true
  fi
fi

# 确认运行用户存在
if ! id -u "${RUN_USER}" >/dev/null 2>&1; then
  echo "警告: 运行用户 ${RUN_USER} 不存在，改用 root 运行"
  RUN_USER="root"
fi

chown -R "${RUN_USER}:${RUN_USER}" "${INSTALL_DIR}"

echo "[4/6] 安装依赖 (npm ci / npm i)..."
# 使用登录交互式 shell 以加载可能的用户环境
sudo -u "${RUN_USER}" bash -lc "cd '${INSTALL_DIR}' && if [ -f package-lock.json ]; then npm ci; else npm i; fi"

echo "[5/6] 创建 systemd 服务: ${SERVICE_NAME}.service ..."
NODE_BIN="$(command -v node || echo /usr/bin/node)"
UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"

AFTER_UNITS="network-online.target"
WANTS_UNITS="network-online.target"
if [[ "${INSTALL_DIR}" == /mnt/disk* ]]; then
  # 服务尽量在挂载之后启动（不强制 Requires，避免未配置 fstab 时无法启动）
  AFTER_UNITS="${AFTER_UNITS} mnt-disk.mount"
  WANTS_UNITS="${WANTS_UNITS} mnt-disk.mount"
fi

cat > "${UNIT_PATH}" <<EOF
[Unit]
Description=Sublink Worker
After=${AFTER_UNITS}
Wants=${WANTS_UNITS}

[Service]
User=${RUN_USER}
WorkingDirectory=${INSTALL_DIR}
ExecStart=${NODE_BIN} server.mjs
Environment=PORT=${PORT}
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now "${SERVICE_NAME}"

echo "[6/6] 验证服务状态..."
sleep 1
systemctl --no-pager -l status "${SERVICE_NAME}" || true

cat <<TIP

已完成。请检查：
- 服务端口: ${PORT}
- 访问地址: http://<Armbian_IP>:${PORT}/
- 查看日志: journalctl -u ${SERVICE_NAME} -fn 100
- 重启服务: sudo systemctl restart ${SERVICE_NAME}

注意：如果安装在 /mnt/disk 下，请确保该分区已配置 /etc/fstab 自动挂载，并非 noexec。
TIP

exit 0