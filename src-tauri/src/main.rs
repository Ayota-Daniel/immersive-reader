// Pas de console sous Windows en version finale.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Linux + pilote NVIDIA sous Wayland : sans cela, WebKitGTK s'arrête sur « Error 71 (Protocol error) ».
    // Cette variable garde le rendu matériel sans copie (DMA-BUF) ; elle est sans effet sur les autres GPU.
    // En dernier recours : WEBKIT_DISABLE_DMABUF_RENDERER=1 (fonctionne partout, mais coûte ~2× plus de CPU).
    #[cfg(target_os = "linux")]
    if std::env::var_os("__NV_DISABLE_EXPLICIT_SYNC").is_none() && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // Encore un seul fil d'exécution à ce stade : modifier l'environnement est sûr.
        std::env::set_var("__NV_DISABLE_EXPLICIT_SYNC", "1");
    }
    immersive_reader_lib::run()
}
