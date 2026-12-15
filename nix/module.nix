self:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.maintain;
  toml = pkgs.formats.toml { };
in
{
  options.services.maintain = {
    enable = lib.mkEnableOption "maintain, the always-on findings engine";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.maintain;
      defaultText = lib.literalExpression "maintain.packages.\${system}.maintain";
      description = "The maintain package the daemon runs.";
    };

    extraPackages = lib.mkOption {
      type = lib.types.listOf lib.types.package;
      default = [
        pkgs.git
        pkgs.gh
        pkgs.nix
        pkgs.coreutils
        pkgs.bash
        pkgs.bubblewrap
      ];
      defaultText = lib.literalExpression "[ pkgs.git pkgs.gh pkgs.nix pkgs.coreutils pkgs.bash pkgs.bubblewrap ]";
      example = lib.literalExpression "[ pkgs.git pkgs.gh pkgs.nix pkgs.claude-code pkgs.bun ]";
      description = ''
        Programs the daemon can run: they make up its PATH, next to the maintain package's own
        tools (osv-scanner, gitleaks, bubblewrap, the sandbox fixes need). Add `claude-code` here for agent fixes, and the toolchain
        of your apps (bun, nodejs, cargo, go, uv) for the checks that run in their repositories.
      '';
    };

    settings = lib.mkOption {
      type = toml.type;
      default = { };
      example = lib.literalExpression ''
        {
          schedule.deps = "12h";
          notify.digestHour = 8;
          notify.ntfy = { url = "https://ntfy.example.org"; topic = "maintain"; };
        }
      '';
      description = "Written as maintain's config.toml: the [schedule], [watchers], [detectors], [notify] and [web] tables.";
    };
  };

  config = lib.mkIf cfg.enable {
    xdg.configFile."maintain/config.toml" = lib.mkIf (cfg.settings != { }) {
      source = toml.generate "maintain-config.toml" cfg.settings;
    };

    systemd.user.services.maintain = {
      Unit = {
        Description = "maintain: keeps your apps maintained";
        After = [ "network-online.target" ];
      };
      Service = {
        Type = "simple";
        ExecStart = "${lib.getExe cfg.package} daemon";
        Environment = [
          "PATH=${lib.makeBinPath cfg.extraPackages}:/run/current-system/sw/bin:/usr/bin:/bin"
        ];
        Restart = "on-failure";
        RestartSec = 30;
        Nice = 10;
        IOSchedulingClass = "idle";
        CPUWeight = 20;
        MemoryMax = "2G";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectSystem = "full";
        ProtectKernelTunables = true;
        ProtectControlGroups = true;
        RestrictSUIDSGID = true;
        LockPersonality = true;
      };
      Install.WantedBy = [ "default.target" ];
    };
  };
}
