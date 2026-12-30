import ctypes as c
import json
from contextlib import contextmanager

from project_link import require


class KeychainError(ValueError):
    def __init__(self, status):
        self.status = status


class Keychain:
    def __init__(self):
        ptr = c.c_void_p
        self.core = c.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        self.security = c.CDLL("/System/Library/Frameworks/Security.framework/Security")
        for lib, name, result, *args in (
            (self.core, "CFDictionaryCreateMutable", ptr, ptr, c.c_long, ptr, ptr),
            (self.core, "CFDictionarySetValue", None, ptr, ptr, ptr),
            (self.core, "CFStringCreateWithCString", ptr, ptr, c.c_char_p, c.c_uint32),
            (self.core, "CFDataCreate", ptr, ptr, c.c_char_p, c.c_long),
            (self.core, "CFDataGetLength", c.c_long, ptr),
            (self.core, "CFDataGetBytePtr", ptr, ptr),
            (self.core, "CFRelease", None, ptr),
            (self.security, "SecItemAdd", c.c_int32, ptr, ptr),
            (self.security, "SecItemUpdate", c.c_int32, ptr, ptr),
            (self.security, "SecItemCopyMatching", c.c_int32, ptr, c.POINTER(ptr)),
            (self.security, "SecItemDelete", c.c_int32, ptr),
        ):
            fn = getattr(lib, name)
            fn.argtypes, fn.restype = args, result

    def symbol(self, name):
        return c.c_void_p.in_dll(self.core if name.startswith("kCF") else self.security, name).value

    @contextmanager
    def query(self, *, attributes=False, **items):
        cf = self.core
        allocated = []

        def keep(value):
            require(value)
            allocated.append(value)
            return value

        try:
            q = keep(cf.CFDictionaryCreateMutable(None, 0, None, None))
            fields = items if attributes else {
                "kSecClass": self.symbol("kSecClassGenericPassword"),
                "kSecAttrService": keep(cf.CFStringCreateWithCString(None, b"Workflow Telegram Reader", 0x08000100)),
                "kSecAttrAccount": keep(cf.CFStringCreateWithCString(None, b"workflow-chat-v1", 0x08000100)),
                "kSecAttrSynchronizable": self.symbol("kCFBooleanFalse"),
                **items,
            }
            for key, value in fields.items():
                if isinstance(value, bytes):
                    value = keep(cf.CFDataCreate(None, value, len(value)))
                cf.CFDictionarySetValue(q, self.symbol(key), value)
            yield q
        finally:
            for ref in reversed(allocated):
                cf.CFRelease(ref)

    def save(self, data):
        with self.query(kSecValueData=json.dumps(data).encode()) as q:
            require(self.security.SecItemAdd(q, None) == 0)

    def replace(self, data):
        raw = json.dumps(data).encode()
        require(0 < len(raw) <= 8192)
        with self.query() as q, self.query(attributes=True, kSecValueData=raw) as values:
            status = self.security.SecItemUpdate(q, values)
            if status:
                raise KeychainError(status)

    def read(self, interactive=False):
        result = c.c_void_p()
        options = {} if interactive else {"kSecUseAuthenticationUI": self.symbol("kSecUseAuthenticationUIFail")}
        with self.query(kSecReturnData=self.symbol("kCFBooleanTrue"), **options) as q:
            status = self.security.SecItemCopyMatching(q, c.byref(result))
        if status == -25300:
            return None
        if status:
            raise KeychainError(status)
        require(result.value)
        try:
            n = self.core.CFDataGetLength(result)
            require(0 < n <= 8192)
            return json.loads(c.string_at(self.core.CFDataGetBytePtr(result), n))
        finally:
            self.core.CFRelease(result)

    def forget(self):
        with self.query() as q:
            require(self.security.SecItemDelete(q) in (0, -25300))
