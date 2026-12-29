// swift-tools-version:5.10
// Nova for macOS: the control center in a window, Nova's state in the menu bar, and a
// supervisor that keeps the Nova daemon running. Build the app bundle with ./build.sh.
import PackageDescription

let package = Package(
  name: "Nova",
  platforms: [.macOS(.v14)],
  targets: [
    // what the app knows of Nova's releases in ~/.nova/releases: apart from the app, so its tests run without it
    .target(name: "NovaReleases", path: "Sources/NovaReleases"),
    .executableTarget(name: "Nova", dependencies: ["NovaReleases"], path: "Sources/Nova"),
    .testTarget(name: "NovaReleasesTests", dependencies: ["NovaReleases"], path: "Tests/NovaReleasesTests"),
    .testTarget(name: "NovaTests", dependencies: ["Nova"], path: "Tests/NovaTests"),
  ]
)
