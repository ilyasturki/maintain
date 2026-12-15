{
  description = "maintain: a deterministic findings engine that keeps a solo developer's apps maintained";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs =
    { self, nixpkgs, ... }:
    let
      pkgs = nixpkgs.legacyPackages.x86_64-linux;
    in
    {
      packages.x86_64-linux = rec {
        maintain = pkgs.callPackage ./nix/package.nix { };
        default = maintain;
      };

      homeManagerModules.default = import ./nix/module.nix self;

      checks.x86_64-linux = {
        inherit (self.packages.x86_64-linux) maintain;

        module-eval =
          let
            evaluated = nixpkgs.lib.evalModules {
              modules = [
                (import ./nix/module.nix self)
                {
                  options.xdg.configFile = nixpkgs.lib.mkOption {
                    type = nixpkgs.lib.types.attrsOf nixpkgs.lib.types.anything;
                  };
                  options.systemd.user.services = nixpkgs.lib.mkOption {
                    type = nixpkgs.lib.types.attrsOf nixpkgs.lib.types.anything;
                  };
                  config = {
                    _module.args.pkgs = pkgs;
                    services.maintain = {
                      enable = true;
                      settings.notify.digestHour = 8;
                    };
                  };
                }
              ];
            };
            inherit (evaluated.config.systemd.user.services.maintain) Service;
          in
          assert nixpkgs.lib.hasSuffix "/bin/maintain daemon" Service.ExecStart;
          assert Service.NoNewPrivileges;
          assert nixpkgs.lib.any (nixpkgs.lib.hasInfix "-gh-") Service.Environment;
          assert nixpkgs.lib.any (nixpkgs.lib.hasInfix "/run/current-system/sw/bin") Service.Environment;
          assert evaluated.config.xdg.configFile ? "maintain/config.toml";
          pkgs.runCommand "maintain-module-eval" { } "touch $out";
      };

      devShells.x86_64-linux.default = pkgs.mkShellNoCC {
        packages = [
          pkgs.bun
          pkgs.nodejs
          pkgs.git
          pkgs.osv-scanner
          pkgs.gitleaks
        ];
      };

      # `bun run e2e` enters this shell by itself: Playwright's own downloads don't run on NixOS.
      devShells.x86_64-linux.e2e = pkgs.mkShellNoCC {
        packages = [
          pkgs.bun
          pkgs.nodejs
          pkgs.git
        ];
        PLAYWRIGHT_BROWSERS_PATH = pkgs.playwright-driver.browsers;
        PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "true";
        # e2e/run.ts checks package.json pins the @playwright/test these browsers are for.
        MAINTAIN_PLAYWRIGHT = pkgs.playwright-driver.version;
      };
    };
}
