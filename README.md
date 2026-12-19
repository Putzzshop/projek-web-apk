# SHADOW MUSIC

A Flutter music-player starter for Android and Web with a soft Liquid Glass-inspired interface.

## Included
- Import and play audio files selected by the user (MP3/WAV/M4A and formats supported by the platform decoder).
- Play/pause, next/previous, seek bar, shuffle, repeat, favorites, and library search.
- Responsive layout for phone and desktop-sized screens.

## Requirements
- Flutter SDK (stable channel; Dart 3.4+)
- Android Studio/Android SDK for APK builds
- Chrome for web preview

## Create platform scaffolding
From the parent folder of this project, run:

```bash
cd shadow_music
flutter create --platforms=android,web .
flutter pub get
```

If Flutter reports that the project already exists, continue to the next step.

## Run on Android
Connect an Android phone with USB debugging enabled, or start an emulator:

```bash
flutter devices
flutter run -d <device_id>
```

Build a release APK:

```bash
flutter build apk --release
```

APK output: `build/app/outputs/flutter-apk/app-release.apk`

## Run/build website

```bash
flutter run -d chrome
flutter build web --release
```

Web output: `build/web/`

## Notes
- This first version plays audio files that the user imports. It does not include Spotify's licensed streaming catalog, accounts, cloud sync, or subscription backend.
- To add online streaming, connect a licensed music provider/catalog API and implement its authentication and playback rules. Do not scrape Spotify or redistribute copyrighted audio.
- No APK or web build was produced in this environment because the Flutter SDK is not installed here. Run the commands above on a machine with Flutter installed.
