#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <os/log.h>
#import <unistd.h>

// Record only accessibility capabilities, never content, lengths, labels or identifiers.
static BOOL traceSelection = NO;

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
    CFRange bounds = CFRangeMake(-1, 0);
    if (range && CFGetTypeID((__bridge CFTypeRef)range) == AXValueGetTypeID() &&
        AXValueGetValue((__bridge AXValueRef)range, kAXValueCFRangeType, &bounds) &&
        bounds.location >= 0 && bounds.length > 0) {
        NSString *part = stringForRange(element, kAXStringForRangeParameterizedAttribute, range);
        if (part.length) return part;
    }

    // Chromium rich text selections can span multiple nodes.
    id markers = attribute(element, CFSTR("AXSelectedTextMarkerRange"));
    NSString *selection = stringForRange(element, CFSTR("AXStringForTextMarkerRange"), markers);
    if (traceSelection) {
        os_log(OS_LOG_DEFAULT, "TextShift: text=%d range=%d nonempty=%d markers=%d resolved=%d",
               text != nil, range != nil, bounds.length > 0, markers != nil, selection != nil);
    }
    return selection;
}

static NSString *readFocusedSelection(AXUIElementRef app, BOOL *protectedField) {
    id node = elementAttribute(app, kAXFocusedUIElementAttribute);
    if (traceSelection && !node) os_log(OS_LOG_DEFAULT, "TextShift: no focus");
    // Only follow the focused element's ancestors. Never search unrelated editors.
    for (int depth = 0; node && depth < 24; ++depth) {
        AXUIElementRef element = (__bridge AXUIElementRef)node;
        AXUIElementSetMessagingTimeout(element, 0.12);
        NSString *role = attribute(element, kAXRoleAttribute);
        if (traceSelection) {
            NSArray *roles = @[@"AXWindow", @"AXApplication", @"AXGroup", @"AXTextField", @"AXTextArea",
                               @"AXWebArea", @"AXScrollArea", @"AXStaticText", @"AXSplitGroup"];
            NSString *category = role && [roles containsObject:role] ? role : @"other";
            os_log(OS_LOG_DEFAULT, "TextShift: depth=%d role=%{public}@", depth, category);
        }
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
    BOOL protectedField = NO;
    NSString *text = readFocusedSelection(app, &protectedField);
    if (!text.length && !protectedField) {
        NSString *framework = [target.bundleURL.path stringByAppendingPathComponent:
            @"Contents/Frameworks/Electron Framework.framework"];
        if ([NSFileManager.defaultManager fileExistsAtPath:framework]) {
            // Electron can expose only its window until a client requests its accessibility tree.
            CFStringRef mode = CFSTR("AXManualAccessibility");
            if (![attribute(app, mode) isEqual:@YES]) {
                AXError status = AXUIElementSetAttributeValue(app, mode, kCFBooleanTrue);
                if (traceSelection) os_log(OS_LOG_DEFAULT, "TextShift: enable=%d", status);
            }
            // The renderer publishes the focused editor asynchronously.
            for (int attempt = 0; attempt < 3 && !text.length && !protectedField; ++attempt) {
                usleep(40000 * (attempt + 1));
                text = readFocusedSelection(app, &protectedField);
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
        traceSelection = [target.bundleIdentifier isEqual:@"com.t3tools.t3code"];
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
