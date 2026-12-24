#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <os/log.h>
#import <unistd.h>

// Never simulate Copy, access the pasteboard, or read the entire field.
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

// T3 Code can lose its focused element while Raycast is open. Look only at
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

static NSString *readFocusedSelection(AXUIElementRef app, BOOL allowWindowLookup, BOOL *protectedField) {
    id node = elementAttribute(app, kAXFocusedUIElementAttribute);
    if (!node && allowWindowLookup) node = windowDocument(app);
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
    BOOL allowWindowLookup = [target.bundleIdentifier isEqual:@"com.t3tools.t3code"];
    BOOL protectedField = NO;
    NSString *text = readFocusedSelection(app, allowWindowLookup, &protectedField);
    if (!text.length && !protectedField) {
        NSString *framework = [target.bundleURL.path stringByAppendingPathComponent:
            @"Contents/Frameworks/Electron Framework.framework"];
        if ([NSFileManager.defaultManager fileExistsAtPath:framework]) {
            // Electron can expose only its window until a client requests its accessibility tree.
            CFStringRef mode = CFSTR("AXManualAccessibility");
            if (![attribute(app, mode) isEqual:@YES]) {
                AXUIElementSetAttributeValue(app, mode, kCFBooleanTrue);
            }
            // The renderer publishes the focused editor asynchronously.
            for (int attempt = 0; attempt < 3 && !text.length && !protectedField; ++attempt) {
                usleep(40000 * (attempt + 1));
                text = readFocusedSelection(app, allowWindowLookup, &protectedField);
            }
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
