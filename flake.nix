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

      checks.x86_64-linux = {
        inherit (self.packages.x86_64-linux) maintain;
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
