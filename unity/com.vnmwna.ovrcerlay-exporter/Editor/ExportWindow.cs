#if OVR_SDK && OVR_NDMF && OVR_LILTOON && OVR_VRM
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEngine;
using VRC.SDK3.Avatars.Components;
using Debug = UnityEngine.Debug;

namespace OVRCerlay
{
    internal sealed class ExportWindow : EditorWindow
    {
        private const string Title = "oVRCerlay用VRMに書き出し";
        private const string Menu = "GameObject/" + Title;
        private const int Tile = 132;
        private static readonly string[] SlotLabels = { "使わない", "その他", "喜び", "怒り", "悲しみ", "リラックス", "驚き" };

        [SerializeField] private VRCAvatarDescriptor avatar;
        [SerializeField] private string fileName = "";
        [SerializeField] private bool bakeCloth = true;
        private FaceInfo _face;
        private Vector2 _scroll;
        private Renderer[] _renderers = Array.Empty<Renderer>();
        private readonly HashSet<Renderer> _hidden = new();
        private bool _showRenderers;

        private static string Folder => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "oVRCerlay");
        private static string App => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "ovrcerlay", "oVRCerlay.exe");
        private static string SlotKey(FaceExpression e) => "oVRCerlay.slot." + e.Guid;

        private static VRCAvatarDescriptor Selected => Selection.activeGameObject ? Selection.activeGameObject.GetComponentInParent<VRCAvatarDescriptor>(true) : null;

        [MenuItem(Menu, true)]
        private static bool CanOpen() => Selected && !EditorApplication.isPlayingOrWillChangePlaymode;

        [MenuItem(Menu, false, 20)]
        private static void Open() => Open(Selected);

        /// <summary>初回の準備 (Requirements) が終わったら、選んでいたアバターで開く</summary>
        [InitializeOnLoadMethod]
        private static void Resume()
        {
            var id = SessionState.GetInt("oVRCerlay.open", 0);
            if (id == 0) return;
            SessionState.EraseInt("oVRCerlay.open");
            EditorApplication.delayCall += () =>
            {
                var selected = EditorUtility.InstanceIDToObject(id) as GameObject;
                var target = selected ? selected.GetComponentInParent<VRCAvatarDescriptor>(true) : null;
                if (target) Open(target);
            };
        }

        internal static ExportWindow Open(VRCAvatarDescriptor target)
        {
            var window = GetWindow<ExportWindow>(true, Title);
            window.minSize = new Vector2(Tile * 4 + 56, 480);
            window.avatar = target;
            window.fileName = DefaultName(target);
            window.Reload();
            return window;
        }

        private void Reload()
        {
            ExpressionThumbnails.Release(_face);
            _face = Read(avatar);
            _hidden.Clear();
            OnHierarchyChange();
            ExpressionThumbnails.Render(avatar, _face);
            Repaint();
        }

        /// <summary>同じ素体だとアバター名が重なるので、プロジェクト名を使う</summary>
        internal static string DefaultName(VRCAvatarDescriptor target)
        {
            var project = Path.GetFileName(Directory.GetCurrentDirectory());
            var several = target.gameObject.scene.GetRootGameObjects().SelectMany(o => o.GetComponentsInChildren<VRCAvatarDescriptor>()).Count() > 1;
            return Safe(several ? project + "_" + target.name : project);
        }

        private static string Safe(string name) => string.Concat(name.Select(c => Path.GetInvalidFileNameChars().Contains(c) ? '_' : c)).Trim(' ', '.');

        internal static FaceInfo Read(VRCAvatarDescriptor target)
        {
            var face = new FaceInfo(target);
            // 一度選んだ割り当ては、同じ素体の別プロジェクトでも使い回す
            foreach (var e in face.Expressions)
            {
                var saved = EditorPrefs.GetInt(SlotKey(e), -1);
                if (saved >= 0 && saved < SlotLabels.Length) Assign(face, e, (Slot)saved);
            }
            return face;
        }

        /// <summary>喜びなどの標準表情は1つずつなので、先に割り当てていた表情は「その他」へ戻す</summary>
        private static FaceExpression Assign(FaceInfo face, FaceExpression target, Slot slot)
        {
            var old = slot > Slot.Other ? face.Expressions.FirstOrDefault(e => e != target && e.Slot == slot) : null;
            if (old != null) old.Slot = Slot.Other;
            target.Slot = slot;
            return old;
        }

        /// <summary>開いたあとに着替えても、一覧を実際に写るものに合わせる</summary>
        private void OnHierarchyChange()
        {
            if (!avatar) return;
            // 顔を外すと表情も口パクも動かなくなるので、選ばせない
            _renderers = avatar.GetComponentsInChildren<Renderer>().Where(r => r.enabled && AvatarExporter.MeshOf(r) && r != _face?.Mesh).ToArray();
            _hidden.IntersectWith(_renderers);
            Repaint();
        }

        private void OnFocus() => OnHierarchyChange();

        private void OnDisable() => ExpressionThumbnails.Release(_face);

        private void OnGUI()
        {
            if (!avatar)
            {
                EditorGUILayout.HelpBox("ヒエラルキーでアバターを右クリックして、もう一度開いてください。", MessageType.Info);
                return;
            }
            if (_face == null) Reload();

            EditorGUILayout.Space();
            using (new EditorGUI.DisabledScope(true)) EditorGUILayout.ObjectField("アバター", avatar, typeof(VRCAvatarDescriptor), true);
            fileName = EditorGUILayout.TextField("ファイル名", fileName);
            bakeCloth = EditorGUILayout.ToggleLeft("服のシワを濃く見せる", bakeCloth);
            if (!_face!.Mesh) EditorGUILayout.HelpBox("顔のメッシュが見つからないので、表情と口パクは動きません。", MessageType.Warning);
            else if (_face.Blink.Length == 0) EditorGUILayout.HelpBox("まばたき用のモーフが見つからないので、まばたきは動きません。", MessageType.Warning);

            EditorGUILayout.Space();
            using (var scroll = new EditorGUILayout.ScrollViewScope(_scroll))
            {
                _scroll = scroll.scrollPosition;
                DrawRenderers();
                EditorGUILayout.Space();
                EditorGUILayout.LabelField($"表情 ({_face.Expressions.Count})", EditorStyles.boldLabel);
                EditorGUILayout.LabelField("喜び〜驚きはショートカットで、「その他」は oVRCerlay の操作パネルから出せます。", EditorStyles.wordWrappedMiniLabel);
                var columns = Mathf.Max(1, (int)((position.width - 24) / (Tile + 6)));
                for (var i = 0; i < _face.Expressions.Count; i += columns)
                    using (new EditorGUILayout.HorizontalScope())
                        foreach (var e in _face.Expressions.Skip(i).Take(columns)) DrawTile(e);
            }

            EditorGUILayout.Space();
            EditorGUILayout.LabelField("VRMへの変換と利用は、アバターや衣装それぞれの利用規約の範囲で行ってください。", EditorStyles.wordWrappedMiniLabel);
            using (new EditorGUI.DisabledScope(Safe(fileName).Length == 0))
                if (GUILayout.Button("書き出す", GUILayout.Height(36))) EditorApplication.delayCall += Export;
            EditorGUILayout.Space();
        }

        private void DrawRenderers()
        {
            _showRenderers = EditorGUILayout.Foldout(_showRenderers, $"写すもの ({_renderers.Length - _hidden.Count} / {_renderers.Length})", true);
            if (!_showRenderers) return;
            using (new EditorGUI.IndentLevelScope())
                foreach (var r in _renderers.Where(r => r))
                {
                    var parent = r.transform.parent == avatar.transform ? "" : $"  ({r.transform.parent.name})";
                    if (EditorGUILayout.ToggleLeft(r.name + parent, !_hidden.Contains(r))) _hidden.Remove(r);
                    else _hidden.Add(r);
                }
        }

        private void DrawTile(FaceExpression e)
        {
            using (new EditorGUILayout.VerticalScope(GUILayout.Width(Tile)))
            {
                var rect = GUILayoutUtility.GetRect(Tile, Tile, GUILayout.ExpandWidth(false));
                var color = GUI.color;
                if (e.Slot == Slot.None) GUI.color = new Color(1, 1, 1, 0.3f);
                if (e.Thumbnail) GUI.DrawTexture(rect, e.Thumbnail, ScaleMode.ScaleToFit);
                GUI.color = color;
                EditorGUILayout.LabelField(e.Name, EditorStyles.centeredGreyMiniLabel, GUILayout.Width(Tile));
                var slot = (Slot)EditorGUILayout.Popup((int)e.Slot, SlotLabels, GUILayout.Width(Tile));
                if (slot == e.Slot) return;
                var old = Assign(_face, e, slot);
                EditorPrefs.SetInt(SlotKey(e), (int)slot);
                if (old != null) EditorPrefs.SetInt(SlotKey(old), (int)old.Slot);
            }
        }

        private void Export()
        {
            if (!avatar) return;
            var file = Path.Combine(Folder, Safe(fileName) + ".vrm");
            if (File.Exists(file) && !EditorUtility.DisplayDialog(Title, $"{Path.GetFileName(file)} は既にあります。上書きしますか？", "上書きする", "やめる")) return;
            var exporter = new AvatarExporter(_face, bakeCloth, _hidden);
            try
            {
                exporter.Export(avatar, file, (text, p) => EditorUtility.DisplayProgressBar(Title, text, p));
            }
            catch (Exception e)
            {
                Debug.LogException(e);
                EditorUtility.ClearProgressBar();
                EditorUtility.DisplayDialog(Title, "書き出せませんでした。元のアバターは変わっていません。\n\n" + e.Message + "\n\n詳しい内容は Console に出ています。", "OK");
                return;
            }
            EditorUtility.ClearProgressBar();

            foreach (var note in exporter.Notes) Debug.Log("[oVRCerlay] " + note);
            var message = file + "\n\n" + string.Join("\n", exporter.Notes.Take(6).Select(n => "・" + n))
                + (exporter.Notes.Count > 6 ? $"\nほか {exporter.Notes.Count - 6} 件は Console に出ています。" : "");
            var installed = File.Exists(App);
            if (!EditorUtility.DisplayDialog("書き出しました", message, installed ? "oVRCerlayで開く" : "フォルダを開く", "閉じる")) return;
            if (installed) Process.Start(new ProcessStartInfo(App, $"\"{file}\"") { UseShellExecute = false });
            else EditorUtility.RevealInFinder(file);
        }
    }
}
#endif
