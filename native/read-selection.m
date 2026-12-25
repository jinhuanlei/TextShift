#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <os/log.h>
#import <signal.h>
#import <unistd.h>

// Accessibility comes first. Only Electron apps and apps that hide their focused control are asked to Copy.
// Never read the entire field.
static id attribute(AXUIElementRef element, CFStringRef name) {
    CFTypeRef value = NULL;
    if (AXUIElementCopyAttributeValue(element, name, &value) != kAXErrorSuccess) return nil;
    return CFBridgingRelease(value);
}

static id elementAttribute(AXUIElementRef element, CFStringRef name) {
    id value = attribute(element, name);
    return value && CFGetTypeID((__bridge CFTypeRef)value) == AXUIElementGetTypeID() ? value : nil;
}

static NSString *stringForRange(AXUIElementRef element, CFStringRef name, id range) {
    if (!range) return nil;
    CFTypeRef value = NULL;
    if (AXUIElementCopyParameterizedAttributeValue(element, name, (__bridge CFTypeRef)range,
            &value) != kAXErrorSuccess) return nil;
    id result = CFBridgingRelease(value);
    return [result isKindOfClass:NSString.class] ? result : nil;
}

static BOOL secure(AXUIElementRef element) {
    return [attribute(element, kAXSubroleAttribute) isEqual:@"AXSecureTextField"] ||
           [attribute(element, CFSTR("AXProtectedContent")) isEqual:@YES];
}

static NSString *selectedText(AXUIElementRef element) {
    id text = attribute(element, kAXSelectedTextAttribute);
    if ([text isKindOfClass:NSString.class] && [text length]) return text;

    id range = attribute(element, kAXSelectedTextRangeAttribute);
    CFRange bounds;
    if (range && CFGetTypeID((__bridge CFTypeRef)range) == AXValueGetTypeID() &&
        AXValueGetValue((__bridge AXValueRef)range, kAXValueCFRangeType, &bounds) &&
        bounds.location >= 0 && bounds.length > 0) {
        NSString *part = stringForRange(element, kAXStringForRangeParameterizedAttribute, range);
        if (part.length) return part;
    }

    // Chromium rich text selections can span multiple nodes.
    id markers = attribute(element, CFSTR("AXSelectedTextMarkerRange"));
    return stringForRange(element, CFSTR("AXStringForTextMarkerRange"), markers);
}

// Electron apps report no focused element while Raycast is open. Look only at
// the window shell, stopping at the document boundary before any page content.
static id windowDocument(AXUIElementRef app) {
    id window = elementAttribute(app, kAXFocusedWindowAttribute) ?: elementAttribute(app, kAXMainWindowAttribute);
    if (!window) {
        NSArray *windows = attribute(app, kAXWindowsAttribute);
        if (![windows isKindOfClass:NSArray.class] || windows.count != 1) return nil;
        window = windows.firstObject;
    }
    const NSUInteger maxNodes = 32;
    NSMutableArray *shell = [NSMutableArray arrayWithObject:window];
    id document = nil;
    for (NSUInteger i = 0; i < shell.count; i++) {
        id node = shell[i];
        if (CFGetTypeID((__bridge CFTypeRef)node) != AXUIElementGetTypeID()) return nil;
        AXUIElementRef element = (__bridge AXUIElementRef)node;
        AXUIElementSetMessagingTimeout(element, 0.12);
        NSString *role = attribute(element, kAXRoleAttribute);
        if ([role isEqual:@"AXWebArea"]) {
            if (document) return nil;
            document = node;
            continue;
        }
        if (i == 0) {
            if (![role isEqual:@"AXWindow"] || [attribute(element, kAXMinimizedAttribute) isEqual:@YES]) return nil;
        } else if (![role isEqual:@"AXGroup"] && ![role isEqual:@"AXScrollArea"] &&
                   ![role isEqual:@"AXSplitGroup"]) {
            continue;
        }
        NSArray *children = attribute(element, kAXChildrenAttribute);
        if (![children isKindOfClass:NSArray.class] || children.count > maxNodes - shell.count) return nil;
        [shell addObjectsFromArray:children];
    }
    return document;
}

static NSString *readFocusedSelection(AXUIElementRef app, BOOL *protectedField) {
    id node = elementAttribute(app, kAXFocusedUIElementAttribute);
    if (!node) node = windowDocument(app);
    // Only follow the focused element's ancestors. Never search unrelated editors.
    for (int depth = 0; node && depth < 24; ++depth) {
        AXUIElementRef element = (__bridge AXUIElementRef)node;
        AXUIElementSetMessagingTimeout(element, 0.12);
        NSString *role = attribute(element, kAXRoleAttribute);
        BOOL document = [role isEqual:@"AXWebArea"];
        if (!depth || document || [role isEqual:@"AXTextArea"] || [role isEqual:@"AXTextField"]) {
            if (secure(element)) {
                *protectedField = YES;
                return nil;
            }
            NSString *text = selectedText(element);
            if (text.length) return text;
        }
        if (document || [role isEqual:@"AXWindow"] || [role isEqual:@"AXApplication"]) break;
        node = elementAttribute(element, kAXParentAttribute);
    }
    return nil;
}

// Custom-drawn apps such as Zed report only their window as focused.
static BOOL hidesFocusedControl(AXUIElementRef app) {
    id node = elementAttribute(app, kAXFocusedUIElementAttribute);
    if (!node) return YES;
    NSString *role = attribute((__bridge AXUIElementRef)node, kAXRoleAttribute);
    return [role isEqual:@"AXWindow"] || [role isEqual:@"AXApplication"];
}

// Matches the plain Command-C shortcut, so it works in every menu language.
static id enabledCopyItem(AXUIElementRef app) {
    id bar = elementAttribute(app, kAXMenuBarAttribute);
    if (!bar) return nil;
    for (id top in attribute((__bridge AXUIElementRef)bar, kAXChildrenAttribute)) {
        for (id menu in attribute((__bridge AXUIElementRef)top, kAXChildrenAttribute)) {
            for (id node in attribute((__bridge AXUIElementRef)menu, kAXChildrenAttribute)) {
                AXUIElementRef item = (__bridge AXUIElementRef)node;
                if (![attribute(item, kAXMenuItemCmdCharAttribute) isEqual:@"C"] ||
                    ![attribute(item, kAXMenuItemCmdModifiersAttribute) isEqual:@0]) continue;
                return [attribute(item, kAXEnabledAttribute) isEqual:@YES] ? node : nil;
            }
        }
    }
    return nil;
}

static BOOL contains(NSData *data, NSString *text) {
    NSData *bytes = [text dataUsingEncoding:NSUTF16LittleEndianStringEncoding];
    return data && [data rangeOfData:bytes options:0 range:NSMakeRange(0, data.length)].location != NSNotFound;
}

// Editors copy the whole line when nothing is selected. Zed and VS Code say so in their metadata.
// Returns nil when the app does not say.
static NSNumber *copiedWholeLine(NSPasteboard *pasteboard) {
    NSData *metadata = [pasteboard dataForType:@"zed-metadata"] ?: [pasteboard dataForType:@"dev.gpui.metadata"];
    id parts = metadata ? [NSJSONSerialization JSONObjectWithData:metadata options:0 error:nil] : nil;
    if ([parts isKindOfClass:NSArray.class]) {
        for (id part in parts) {
            if ([part isKindOfClass:NSDictionary.class] && [part[@"is_entire_line"] isEqual:@YES]) return @YES;
        }
        return @NO;
    }
    NSData *web = [pasteboard dataForType:@"org.chromium.web-custom-data"];
    if (contains(web, @"\"isFromEmptySelection\":true")) return @YES;
    if (contains(web, @"\"isFromEmptySelection\":false")) return @NO;
    return nil;
}

static NSString *copiedSelection(NSPasteboard *pasteboard, BOOL reportedEmpty) {
    NSArray *types = pasteboard.types;
    if ([types containsObject:NSPasteboardTypeFileURL] ||
        [types containsObject:@"org.nspasteboard.ConcealedType"]) return nil;
    // VS Code reports an empty selection even when text is selected, so its metadata decides.
    // Obsidian copies the line without metadata, so there the reported empty selection decides.
    NSNumber *wholeLine = copiedWholeLine(pasteboard);
    if (wholeLine ? wholeLine.boolValue : reportedEmpty) return nil;
    return [pasteboard stringForType:NSPasteboardTypeString];
}

// Called after no selected text was found, so an answer here means an empty selection.
static BOOL reportsEmptySelection(AXUIElementRef app) {
    id document = windowDocument(app);
    return document && attribute((__bridge AXUIElementRef)document, CFSTR("AXSelectedTextMarkerRange"));
}

static NSString *selectionByCopy(AXUIElementRef app, NSPasteboard *pasteboard) {
    id item = enabledCopyItem(app);
    if (!item) return nil;
    BOOL reportedEmpty = reportsEmptySelection(app);

    NSMutableArray *saved = [NSMutableArray array];
    for (NSPasteboardItem *original in pasteboard.pasteboardItems) {
        NSPasteboardItem *backup = [NSPasteboardItem new];
        for (NSPasteboardType type in original.types) {
            NSData *data = [original dataForType:type];
            // Leave a clipboard that cannot be restored completely untouched.
            if (!data || ![backup setData:data forType:type]) return nil;
        }
        [saved addObject:backup];
    }

    // The caller stops a slow helper with SIGTERM. Restore the clipboard first.
    void (*previous)(int) = signal(SIGTERM, SIG_IGN);
    NSInteger before = pasteboard.changeCount;
    AXUIElementPerformAction((__bridge AXUIElementRef)item, kAXPressAction);
    for (int wait = 0; wait < 80 && (pasteboard.changeCount == before ||
            ![pasteboard stringForType:NSPasteboardTypeString]); ++wait) usleep(5000);
    NSString *text = nil;
    if (pasteboard.changeCount != before) {
        usleep(20000); // The app adds its metadata after the text.
        NSInteger copied = pasteboard.changeCount;
        text = copiedSelection(pasteboard, reportedEmpty);
        // Keep anything another app or the user copied in the meantime.
        if (pasteboard.changeCount == copied) {
            [pasteboard clearContents];
            if (saved.count && ![pasteboard writeObjects:saved]) {
                os_log_error(OS_LOG_DEFAULT, "TextShift: clipboard could not be restored");
            }
        }
    }
    signal(SIGTERM, previous);
    return text;
}

static NSRunningApplication *sourceApp(NSString *path) {
    NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
    NSRunningApplication *front = workspace.frontmostApplication;
    if ([front.bundleURL.path isEqualToString:path]) return front;

    // Raycast may have focus while its API reports the originating app.
    if (![front.bundleIdentifier isEqualToString:@"com.raycast.macos"]) return nil;
    NSRunningApplication *match = nil;
    for (NSRunningApplication *app in workspace.runningApplications) {
        if (![app.bundleURL.path isEqualToString:path]) continue;
        if (match) return nil;
        match = app;
    }
    return match;
}

static NSString *readSelection(NSRunningApplication *target) {
    AXUIElementRef app = AXUIElementCreateApplication(target.processIdentifier);
    if (!app) return nil;
    AXUIElementSetMessagingTimeout(app, 0.12);
    BOOL protectedField = NO;
    NSString *text = readFocusedSelection(app, &protectedField);
    if (!text.length && !protectedField) {
        NSString *framework = [target.bundleURL.path stringByAppendingPathComponent:
            @"Contents/Frameworks/Electron Framework.framework"];
        BOOL electron = [NSFileManager.defaultManager fileExistsAtPath:framework];
        if (electron) {
            // Electron can expose only its window until a client requests its accessibility tree.
            CFStringRef mode = CFSTR("AXManualAccessibility");
            if (![attribute(app, mode) isEqual:@YES]) {
                AXUIElementSetAttributeValue(app, mode, kCFBooleanTrue);
            }
            // The renderer publishes the focused editor asynchronously.
            for (int attempt = 0; attempt < 3 && !text.length && !protectedField; ++attempt) {
                usleep(40000 * (attempt + 1));
                text = readFocusedSelection(app, &protectedField);
            }
        }
        if (!text.length && !protectedField && (electron || hidesFocusedControl(app))) {
            text = selectionByCopy(app, NSPasteboard.generalPasteboard);
        }
    }
    CFRelease(app);
    return text;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 2 || !AXIsProcessTrusted()) return 0;
        NSString *path = [NSString stringWithUTF8String:argv[1]].stringByStandardizingPath;
        NSRunningApplication *target = sourceApp(path);
        if (!target || target.processIdentifier <= 0) return 0;
        // Applies to every element, including the menu items.
        AXUIElementRef system = AXUIElementCreateSystemWide();
        AXUIElementSetMessagingTimeout(system, 0.12);
        CFRelease(system);
        NSString *text = readSelection(target);
        if (text.length && sourceApp(path).processIdentifier == target.processIdentifier) {
            NSData *bytes = [text dataUsingEncoding:NSUTF8StringEncoding];
            [NSFileHandle.fileHandleWithStandardOutput writeData:bytes];
            os_log(OS_LOG_DEFAULT, "TextShift: selected text available");
        } else {
            os_log(OS_LOG_DEFAULT, "TextShift: no readable selection");
        }
    }
    return 0;
}
