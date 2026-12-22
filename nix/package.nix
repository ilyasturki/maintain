{
  lib,
  stdenv,
  bun,
  makeWrapper,
  osv-scanner,
  gitleaks,
  bubblewrap,
  util-linux,
}:

let
  packageJSON = lib.importJSON ../package.json;

  deps = stdenv.mkDerivation {
    pname = "${packageJSON.name}-deps";
    inherit (packageJSON) version;

    src = lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions [
        ../package.json
        ../bun.lock
      ];
    };

    nativeBuildInputs = [ bun ];

    # --ignore-scripts keeps install scripts from running: the native addons
    # (rolldown, esbuild) arrive as prebuilt optional packages.
    buildPhase = ''
      export HOME="$TMPDIR"
      bun install --frozen-lockfile --ignore-scripts
    '';

    installPhase = ''
      mkdir -p "$out"
      cp -R node_modules "$out/node_modules"
    '';

    dontFixup = true;

    outputHashMode = "recursive";
    outputHashAlgo = "sha256";
    # Refresh after bun.lock changes: set to lib.fakeHash, build, copy the hash Nix reports.
    outputHash = "sha256-16Wo9T5z253ly0PVqfLCedOEzeuW636O27ic5UKphx4=";
  };
in
stdenv.mkDerivation {
  pname = packageJSON.name;
  inherit (packageJSON) version;

  # The sandbox sees only this fileset, and it has no network.
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../bun.lock
      ../tsconfig.json
      ../scripts/build.ts
      ../src
      ../ui
    ];
  };

  nativeBuildInputs = [
    bun
    makeWrapper
  ];

  buildPhase = ''
    runHook preBuild
    export HOME="$TMPDIR"
    cp -R ${deps}/node_modules node_modules
    chmod -R u+w node_modules
    export MAINTAIN_OUT="$PWD/maintain"
    bun scripts/build.ts
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    install -Dm755 maintain "$out/bin/maintain"
    wrapProgram "$out/bin/maintain" --prefix PATH : ${
      lib.makeBinPath [
        osv-scanner
        gitleaks
        bubblewrap
        util-linux
      ]
    }
    runHook postInstall
  '';

  # Stripping or patching the compiled executable would cut off the payload Bun appends to it.
  dontFixup = true;

  doInstallCheck = true;
  installCheckPhase = ''
    "$out/bin/maintain" --version
  '';

  meta = {
    description = packageJSON.description;
    license = lib.licenses.agpl3Only;
    mainProgram = "maintain";
    platforms = [ "x86_64-linux" ];
  };
}
