-- Dentro do aplicativo, no Windows, a janela do mpv nasce atrás da camada em que o Electron desenha.
-- Este script a traz para a frente sempre que o vídeo abre.
local ok, ffi = pcall(require, "ffi")
if not ok or ffi.os ~= "Windows" then
    mp.msg.error("sem acesso às funções do Windows: o vídeo pode ficar escondido")
    return
end

ffi.cdef [[
    void *FindWindowExA(void *parent, void *after, const char *class, const char *title);
    int SetWindowPos(void *window, void *after, int x, int y, int width, int height, unsigned int flags);
]]
local user32 = ffi.load("user32")
local parent = tonumber(mp.get_opt("kino_window"))
-- Só a ordem: não move, não redimensiona e não rouba o foco.
local NOSIZE, NOMOVE, NOACTIVATE = 0x1, 0x2, 0x10

local function raise()
    if not parent then return end
    local window = user32.FindWindowExA(ffi.cast("void *", parent), nil, "mpv", nil)
    if window ~= nil then
        user32.SetWindowPos(window, nil, 0, 0, 0, 0, NOSIZE + NOMOVE + NOACTIVATE)
    end
end

mp.observe_property("vo-configured", "bool", function(_, ready)
    if ready then raise() end
end)
mp.register_event("file-loaded", raise)
