// SHADOW MUSIC | Flutter/Dart 3 | Android + Web | Local-file audio player
import 'dart:typed_data';
import 'package:audioplayers/audioplayers.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';

void main() => runApp(const ShadowMusicApp());

class ShadowMusicApp extends StatelessWidget {
  const ShadowMusicApp({super.key});

  @override
  Widget build(BuildContext context) {
    const ink = Color(0xFF171923);
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      title: 'SHADOW MUSIC',
      theme: ThemeData(
        useMaterial3: true,
        scaffoldBackgroundColor: const Color(0xFFF3F5F9),
        colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF7779E8), brightness: Brightness.light),
        fontFamily: 'Roboto',
      ),
      home: const MusicHome(),
    );
  }
}

class Track {
  Track({required this.name, required this.bytes, required this.sizeLabel});
  final String name;
  final Uint8List bytes;
  final String sizeLabel;
}

class MusicHome extends StatefulWidget {
  const MusicHome({super.key});
  @override
  State<MusicHome> createState() => _MusicHomeState();
}

class _MusicHomeState extends State<MusicHome> {
  final AudioPlayer _player = AudioPlayer();
  final List<Track> _tracks = [];
  final Set<int> _favorites = {};
  int _current = -1;
  bool _playing = false;
  bool _shuffle = false;
  bool _repeat = false;
  Duration _position = Duration.zero;
  Duration _duration = Duration.zero;
  String _query = '';
  String _tab = 'Home';

  @override
  void initState() {
    super.initState();
    _player.onPositionChanged.listen((value) {
      if (mounted) setState(() => _position = value);
    });
    _player.onDurationChanged.listen((value) {
      if (mounted) setState(() => _duration = value);
    });
    _player.onPlayerStateChanged.listen((value) {
      if (mounted) setState(() => _playing = value == PlayerState.playing);
    });
    _player.onPlayerComplete.listen((_) => _next());
  }

  @override
  void dispose() {
    _player.dispose();
    super.dispose();
  }

  Future<void> _importTracks() async {
    try {
      final result = await FilePicker.platform.pickFiles(
        type: FileType.audio,
        allowMultiple: true,
        withData: true,
      );
      if (result == null) return;
      final added = <Track>[];
      for (final file in result.files) {
        final data = file.bytes;
        if (data == null || data.isEmpty) continue;
        added.add(Track(name: file.name, bytes: data, sizeLabel: _formatBytes(file.size)));
      }
      if (!mounted) return;
      setState(() => _tracks.addAll(added));
      if (_current == -1 && _tracks.isNotEmpty) await _playAt(0);
      if (added.isEmpty) _message('File tidak dapat dibaca. Coba pilih file audio lain.');
    } catch (e) {
      _message('Gagal mengimpor audio: $e');
    }
  }

  Future<void> _playAt(int index) async {
    if (index < 0 || index >= _tracks.length) return;
    try {
      setState(() {
        _current = index;
        _position = Duration.zero;
        _duration = Duration.zero;
      });
      await _player.stop();
      await _player.play(BytesSource(_tracks[index].bytes));
    } catch (e) {
      _message('Audio tidak bisa diputar: $e');
    }
  }

  Future<void> _togglePlayback() async {
    if (_tracks.isEmpty) {
      await _importTracks();
      return;
    }
    if (_current < 0) return _playAt(0);
    if (_playing) {
      await _player.pause();
    } else {
      await _player.resume();
    }
  }

  Future<void> _next() async {
    if (_tracks.isEmpty) return;
    if (_repeat && _current >= 0) return _playAt(_current);
    final next = _shuffle && _tracks.length > 1
        ? (_current + 1 + DateTime.now().millisecond % (_tracks.length - 1)) % _tracks.length
        : (_current + 1) % _tracks.length;
    await _playAt(next);
  }

  Future<void> _previous() async {
    if (_tracks.isEmpty) return;
    if (_position.inSeconds > 3) {
      await _player.seek(Duration.zero);
      return;
    }
    await _playAt((_current - 1 + _tracks.length) % _tracks.length);
  }

  void _message(String value) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(value)));
  }

  String _formatBytes(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
  }

  String _time(Duration value) {
    final m = value.inMinutes.remainder(60).toString().padLeft(2, '0');
    final s = value.inSeconds.remainder(60).toString().padLeft(2, '0');
    return '$m:$s';
  }

  List<int> get _visibleTracks {
    final source = _tab == 'Favorites'
        ? _favorites.toList()..sort()
        : List<int>.generate(_tracks.length, (i) => i);
    return source.where((i) => i < _tracks.length && _tracks[i].name.toLowerCase().contains(_query.toLowerCase())).toList();
  }

  @override
  Widget build(BuildContext context) {
    final currentTrack = _current >= 0 && _current < _tracks.length ? _tracks[_current] : null;
    final maxMs = _duration.inMilliseconds > 0 ? _duration.inMilliseconds.toDouble() : 1.0;
    return Scaffold(
      body: Container(
        decoration: const BoxDecoration(
          gradient: LinearGradient(begin: Alignment.topLeft, end: Alignment.bottomRight,
            colors: [Color(0xFFF9FAFF), Color(0xFFE9ECF7), Color(0xFFF7F8FC)]),
        ),
        child: SafeArea(
          child: Column(children: [
            _header(),
            Expanded(child: Row(children: [
              if (MediaQuery.sizeOf(context).width > 720) _sidebar(),
              Expanded(child: _mainContent()),
            ])),
            if (currentTrack != null) _playerBar(currentTrack, maxMs),
          ]),
        ),
      ),
      floatingActionButton: MediaQuery.sizeOf(context).width <= 720
          ? FloatingActionButton.extended(onPressed: _importTracks, icon: const Icon(Icons.add), label: const Text('Tambah lagu'))
          : null,
    );
  }

  Widget _header() => Padding(
    padding: const EdgeInsets.fromLTRB(22, 16, 22, 12),
    child: Row(children: [
      Container(width: 42, height: 42, decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(15), gradient: const LinearGradient(colors: [Color(0xFF7779E8), Color(0xFFB5A8F5)]),
        boxShadow: [BoxShadow(color: const Color(0xFF7779E8).withOpacity(.25), blurRadius: 18, offset: const Offset(0, 7))]),
        child: const Icon(Icons.graphic_eq_rounded, color: Colors.white, size: 25)),
      const SizedBox(width: 12),
      const Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text('SHADOW MUSIC', style: TextStyle(fontWeight: FontWeight.w900, letterSpacing: 1.5, fontSize: 16, color: Color(0xFF202333))),
        Text('YOUR SOUND. YOUR SPACE.', style: TextStyle(fontSize: 9, letterSpacing: 1.7, color: Color(0xFF85899B))),
      ]),
      const Spacer(),
      if (MediaQuery.sizeOf(context).width > 720) SizedBox(width: 280, height: 42, child: TextField(
        onChanged: (v) => setState(() => _query = v),
        decoration: InputDecoration(hintText: 'Cari lagu di library...', prefixIcon: const Icon(Icons.search, size: 19),
          filled: true, fillColor: Colors.white.withOpacity(.72), contentPadding: EdgeInsets.zero,
          border: OutlineInputBorder(borderRadius: BorderRadius.circular(16), borderSide: BorderSide.none)),
      )),
      const SizedBox(width: 10),
      _glassIcon(Icons.more_horiz, () => _message('SHADOW MUSIC • Versi 1.0')),
    ]),
  );

  Widget _sidebar() => Container(width: 205, margin: const EdgeInsets.fromLTRB(18, 8, 8, 18), padding: const EdgeInsets.all(12),
    decoration: _glassDecoration(24), child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      const Padding(padding: EdgeInsets.fromLTRB(12, 10, 12, 14), child: Text('MENU', style: TextStyle(fontSize: 10, letterSpacing: 2, color: Color(0xFF9296A8), fontWeight: FontWeight.bold))),
      _navItem(Icons.home_rounded, 'Home'), _navItem(Icons.favorite_rounded, 'Favorites'),
      _navItem(Icons.library_music_rounded, 'Your Library'),
      const Spacer(),
      Container(padding: const EdgeInsets.all(14), decoration: BoxDecoration(color: const Color(0xFF7779E8).withOpacity(.09), borderRadius: BorderRadius.circular(18)),
        child: const Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Icon(Icons.headphones_rounded, color: Color(0xFF7779E8), size: 24), SizedBox(height: 9),
          Text('Music feels better here.', style: TextStyle(fontWeight: FontWeight.bold, color: Color(0xFF35384B))),
          SizedBox(height: 4), Text('Import your own audio and press play.', style: TextStyle(fontSize: 11, height: 1.4, color: Color(0xFF85899B))),
        ])),
    ]));

  Widget _navItem(IconData icon, String label) {
    final selected = _tab == label || (_tab == 'Your Library' && label == 'Home');
    return Padding(padding: const EdgeInsets.only(bottom: 5), child: InkWell(borderRadius: BorderRadius.circular(14), onTap: () => setState(() => _tab = label == 'Your Library' ? 'Home' : label),
      child: Container(padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12), decoration: BoxDecoration(color: selected ? const Color(0xFF7779E8).withOpacity(.12) : Colors.transparent, borderRadius: BorderRadius.circular(14)),
        child: Row(children: [Icon(icon, size: 19, color: selected ? const Color(0xFF7779E8) : const Color(0xFF85899B)), const SizedBox(width: 12), Text(label, style: TextStyle(fontWeight: selected ? FontWeight.bold : FontWeight.w500, color: selected ? const Color(0xFF5558C9) : const Color(0xFF777B8E), fontSize: 13))]))));
  }

  Widget _mainContent() => SingleChildScrollView(padding: const EdgeInsets.fromLTRB(16, 8, 22, 22), child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
    if (MediaQuery.sizeOf(context).width <= 720) Padding(padding: const EdgeInsets.only(bottom: 14), child: TextField(onChanged: (v) => setState(() => _query = v), decoration: InputDecoration(hintText: 'Cari lagu...', prefixIcon: const Icon(Icons.search), filled: true, fillColor: Colors.white.withOpacity(.8), border: OutlineInputBorder(borderRadius: BorderRadius.circular(16), borderSide: BorderSide.none)))),
    _hero(),
    const SizedBox(height: 24),
    Row(children: [Text(_tab == 'Favorites' ? 'Your favorites' : 'Your library', style: const TextStyle(fontSize: 21, fontWeight: FontWeight.w800, color: Color(0xFF242738))), const Spacer(), TextButton.icon(onPressed: _importTracks, icon: const Icon(Icons.add, size: 18), label: const Text('Import music'))]),
    const SizedBox(height: 8),
    if (_visibleTracks.isEmpty) _emptyState() else ..._visibleTracks.map(_trackTile),
  ]));

  Widget _hero() => Container(width: double.infinity, padding: const EdgeInsets.all(24), decoration: BoxDecoration(
    borderRadius: BorderRadius.circular(28), gradient: const LinearGradient(begin: Alignment.topLeft, end: Alignment.bottomRight, colors: [Color(0xFF7779E8), Color(0xFF9C91E9), Color(0xFFC4B8F4)]),
    boxShadow: [BoxShadow(color: const Color(0xFF7779E8).withOpacity(.2), blurRadius: 24, offset: const Offset(0, 12))]),
    child: Stack(children: [Positioned(right: 0, top: -12, child: Icon(Icons.album_rounded, size: 142, color: Colors.white.withOpacity(.13))),
      Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Container(padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 6), decoration: BoxDecoration(color: Colors.white.withOpacity(.2), borderRadius: BorderRadius.circular(20)), child: const Text('LISTEN DIFFERENT', style: TextStyle(color: Colors.white, fontSize: 9, letterSpacing: 2, fontWeight: FontWeight.bold))),
        const SizedBox(height: 17), const Text('Your music.\nYour universe.', style: TextStyle(color: Colors.white, fontSize: 29, height: 1.1, fontWeight: FontWeight.w900, letterSpacing: -.5)),
        const SizedBox(height: 10), Text('A little space for every sound you love.', style: TextStyle(color: Colors.white.withOpacity(.85), fontSize: 12)),
        const SizedBox(height: 20), ElevatedButton.icon(onPressed: _importTracks, icon: const Icon(Icons.add_rounded, size: 18), label: const Text('Add your music'), style: ElevatedButton.styleFrom(backgroundColor: Colors.white, foregroundColor: const Color(0xFF6466D1), elevation: 0, padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 13), shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)))),
      ])]));

  Widget _emptyState() => Container(width: double.infinity, padding: const EdgeInsets.symmetric(vertical: 36, horizontal: 18), decoration: _glassDecoration(22), child: Column(children: [
    Container(width: 62, height: 62, decoration: BoxDecoration(color: const Color(0xFF7779E8).withOpacity(.1), shape: BoxShape.circle), child: const Icon(Icons.music_note_rounded, color: Color(0xFF7779E8), size: 30)),
    const SizedBox(height: 14), const Text('Your library is waiting', style: TextStyle(fontWeight: FontWeight.bold, fontSize: 16, color: Color(0xFF343749))),
    const SizedBox(height: 6), const Text('Import MP3, WAV, M4A, or other supported audio files.', textAlign: TextAlign.center, style: TextStyle(color: Color(0xFF85899B), fontSize: 12)),
    const SizedBox(height: 16), OutlinedButton.icon(onPressed: _importTracks, icon: const Icon(Icons.upload_file), label: const Text('Choose audio files')),
  ]));

  Widget _trackTile(int index) {
    final track = _tracks[index];
    final active = index == _current;
    final favorite = _favorites.contains(index);
    return Container(margin: const EdgeInsets.only(bottom: 8), decoration: BoxDecoration(color: active ? Colors.white.withOpacity(.95) : Colors.white.withOpacity(.58), borderRadius: BorderRadius.circular(17), border: Border.all(color: active ? const Color(0xFFAAA8F0).withOpacity(.55) : Colors.white.withOpacity(.75))),
      child: ListTile(contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 2), onTap: () => _playAt(index),
        leading: Container(width: 43, height: 43, decoration: BoxDecoration(borderRadius: BorderRadius.circular(13), gradient: LinearGradient(colors: active ? [const Color(0xFF7779E8), const Color(0xFFB5A8F5)] : [const Color(0xFFE6E8F7), const Color(0xFFF5F5FC)])), child: Icon(active && _playing ? Icons.graphic_eq_rounded : Icons.music_note_rounded, color: active ? Colors.white : const Color(0xFF8588B9))),
        title: Text(track.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontWeight: FontWeight.bold, fontSize: 13, color: active ? const Color(0xFF5558C9) : const Color(0xFF35384A))),
        subtitle: Text(track.sizeLabel, style: const TextStyle(fontSize: 10, color: Color(0xFF9699A8))),
        trailing: Row(mainAxisSize: MainAxisSize.min, children: [IconButton(tooltip: 'Favorite', onPressed: () => setState(() { favorite ? _favorites.remove(index) : _favorites.add(index); }), icon: Icon(favorite ? Icons.favorite : Icons.favorite_border, color: favorite ? const Color(0xFFE4779B) : const Color(0xFF9A9CAD), size: 20)), Icon(Icons.play_circle_outline_rounded, color: active ? const Color(0xFF7779E8) : const Color(0xFF9A9CAD), size: 23)])));
  }

  Widget _playerBar(Track track, double maxMs) => Container(margin: const EdgeInsets.fromLTRB(14, 4, 14, 12), padding: const EdgeInsets.fromLTRB(15, 10, 15, 9), decoration: _glassDecoration(22).copyWith(boxShadow: [BoxShadow(color: const Color(0xFF40456B).withOpacity(.09), blurRadius: 24, offset: const Offset(0, 8))]),
    child: Column(mainAxisSize: MainAxisSize.min, children: [
      Row(children: [Container(width: 42, height: 42, decoration: BoxDecoration(borderRadius: BorderRadius.circular(13), gradient: const LinearGradient(colors: [Color(0xFF7779E8), Color(0xFFB5A8F5)])), child: const Icon(Icons.music_note, color: Colors.white)), const SizedBox(width: 11), Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [Text(track.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 12, color: Color(0xFF343749))), const Text('NOW PLAYING', style: TextStyle(fontSize: 9, letterSpacing: 1.3, color: Color(0xFF9296A8)))])),
        IconButton(onPressed: () => setState(() { _favorites.contains(_current) ? _favorites.remove(_current) : _favorites.add(_current); }), icon: Icon(_favorites.contains(_current) ? Icons.favorite : Icons.favorite_border, color: const Color(0xFFE4779B))),
        IconButton(onPressed: () => setState(() => _shuffle = !_shuffle), icon: Icon(Icons.shuffle, color: _shuffle ? const Color(0xFF7779E8) : const Color(0xFF9699A8))),
        IconButton(onPressed: _previous, icon: const Icon(Icons.skip_previous_rounded, size: 27)),
        Container(width: 42, height: 42, decoration: const BoxDecoration(color: Color(0xFF7779E8), shape: BoxShape.circle), child: IconButton(onPressed: _togglePlayback, icon: Icon(_playing ? Icons.pause_rounded : Icons.play_arrow_rounded, color: Colors.white, size: 25))),
        IconButton(onPressed: _next, icon: const Icon(Icons.skip_next_rounded, size: 27)),
        IconButton(onPressed: () => setState(() => _repeat = !_repeat), icon: Icon(Icons.repeat_rounded, color: _repeat ? const Color(0xFF7779E8) : const Color(0xFF9699A8))),
      ]),
      Row(children: [Text(_time(_position), style: const TextStyle(fontSize: 9, color: Color(0xFF9296A8))), Expanded(child: Slider(value: _position.inMilliseconds.clamp(0, maxMs.toInt()).toDouble(), max: maxMs, onChanged: (v) => _player.seek(Duration(milliseconds: v.round())), activeColor: const Color(0xFF7779E8), inactiveColor: const Color(0xFFE3E5EF),)), Text(_time(_duration), style: const TextStyle(fontSize: 9, color: Color(0xFF9296A8)))]),
    ]));

  Widget _glassIcon(IconData icon, VoidCallback onTap) => Container(width: 40, height: 40, decoration: _glassDecoration(14), child: IconButton(onPressed: onTap, icon: Icon(icon, color: const Color(0xFF65697C), size: 20)));
  BoxDecoration _glassDecoration(double radius) => BoxDecoration(color: Colors.white.withOpacity(.68), borderRadius: BorderRadius.circular(radius), border: Border.all(color: Colors.white.withOpacity(.9)), boxShadow: [BoxShadow(color: const Color(0xFF596080).withOpacity(.045), blurRadius: 18, offset: const Offset(0, 7))]);
}
