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
          "PATH=${
            lib.makeBinPath [
              pkgs.git
              pkgs.gh
            ]
          }:/run/current-system/sw/bin"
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
